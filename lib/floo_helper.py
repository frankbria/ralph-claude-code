#!/usr/bin/env python3
"""Floo transport helper for Ralph.

Thin CLI over the official Floo Python SDK (``floo-sandbox`` on PyPI) so
lib/sandbox_floo.sh can drive Floo cloud sandboxes from bash. Modeled
directly on lib/e2b_helper.py: every subcommand prints a single JSON object
on stdout (machine-parseable with jq), except:

  exec      streams the remote command's stdout/stderr to the local
            stdout/stderr and exits with the remote exit code
  download  writes a gzipped tar of files changed since the last sync
            marker to stdout (possibly an empty archive)

Secrets never travel via argv: the Floo API key is read from FLOO_KEY
(FLOO_API_KEY, the variable the SDK itself reads, is accepted too and
FLOO_KEY is mapped onto it), ANTHROPIC_API_KEY is read from the
environment, and file content (credential seeding, project upload) arrives
via stdin.

The floo-sandbox SDK surface used here (verified against floo-sandbox
0.2.0 source): ``App.lookup(name, create_if_missing=True)``,
``Sandbox.create(app=..., timeout=..., env=...)``, ``Sandbox.from_id()``,
``Sandbox.exec(*args, workdir=...)`` returning a process whose ``stdout`` /
``stderr`` are iterable and whose ``wait()`` returns the exit code,
``Sandbox.filesystem.write_bytes`` / ``read_bytes``, and
``Sandbox.terminate()``. The sandbox id is ``Sandbox.object_id``.

Exit codes: 0 ok, 1 operation failed, 2 usage error (argparse),
3 SDK not installed, 4 FLOO_KEY missing.
"""

import argparse
import json
import os
import shlex
import sys

# Ralph's convention is FLOO_KEY; the SDK reads FLOO_API_KEY. Map before
# importing so the SDK's client picks the key up from the environment.
if os.environ.get("FLOO_KEY") and not os.environ.get("FLOO_API_KEY"):
    os.environ["FLOO_API_KEY"] = os.environ["FLOO_KEY"]

try:
    from floo_sandbox import App, Sandbox

    _SDK_IMPORT_ERROR = None
except ImportError as exc:  # pragma: no cover - depends on environment
    App = None
    Sandbox = None
    _SDK_IMPORT_ERROR = str(exc)

UPLOAD_STAGING = "/tmp/ralph_upload.tgz"
DOWNLOAD_STAGING = "/tmp/ralph_download.tgz"
CHANGED_LIST = "/tmp/ralph_changed.list"
# Archive member carrying the sandbox's CURRENT file list, so the host can
# propagate sandbox-side deletions/renames (stale-file divergence otherwise)
MANIFEST_NAME = ".ralph_floo_manifest"
MANIFEST_STAGING = os.path.join("/tmp", MANIFEST_NAME)


def _emit(obj):
    print(json.dumps(obj))


def _die(message, code=1):
    _emit({"ok": False, "error": message})
    sys.exit(code)


def _require_sdk():
    if Sandbox is None:
        _die(
            "Floo SDK not installed (pip install floo-sandbox): %s"
            % _SDK_IMPORT_ERROR,
            3,
        )
    if not os.environ.get("FLOO_API_KEY"):
        _die("FLOO_KEY is not set in the environment", 4)


def _connect(sandbox_id):
    try:
        return Sandbox.from_id(sandbox_id)
    except Exception as exc:
        _die("failed to connect to sandbox %s: %s" % (sandbox_id, exc))


def _run(sandbox, script):
    """Run a shell script inside the sandbox and raise on a nonzero exit."""
    proc = sandbox.exec("sh", "-c", script)
    code = proc.wait()
    if code != 0:
        raise RuntimeError("remote command failed (exit %s): %s" % (code, script))


def _sync_marker(workdir):
    # The marker lives NEXT TO the workspace (not inside it) so it is never
    # swept into uploads/downloads of workspace content.
    return os.path.join(
        os.path.dirname(workdir.rstrip("/")), ".ralph_sync_marker"
    )


def cmd_check(_args):
    if Sandbox is None:
        _emit(
            {
                "ok": False,
                "error": "Floo SDK not installed (pip install floo-sandbox): %s"
                % _SDK_IMPORT_ERROR,
            }
        )
        sys.exit(3)
    version = "unknown"
    try:
        from importlib.metadata import version as _pkg_version

        version = _pkg_version("floo-sandbox")
    except Exception as exc:
        print(
            "floo check: could not determine SDK version: %s" % exc,
            file=sys.stderr,
        )
    _emit({"ok": True, "sdk_version": version})


def cmd_create(args):
    _require_sdk()
    try:
        app = App.lookup(args.app, create_if_missing=True)
        kwargs = {"app": app, "timeout": args.timeout}
        # Claude auth travels as a sandbox env var, never on a command line
        if os.environ.get("ANTHROPIC_API_KEY"):
            kwargs["env"] = {"ANTHROPIC_API_KEY": os.environ["ANTHROPIC_API_KEY"]}
        sandbox = Sandbox.create(**kwargs)
    except Exception as exc:
        _die("failed to create sandbox (app: %s): %s" % (args.app, exc))
    _emit({"ok": True, "sandbox_id": sandbox.object_id})


def cmd_connect(args):
    _require_sdk()
    sandbox = _connect(args.sandbox_id)
    _emit({"ok": True, "sandbox_id": sandbox.object_id})


def cmd_info(args):
    _require_sdk()
    sandbox = _connect(args.sandbox_id)
    try:
        # The SDK has no get_info(): poll() returns the sandbox's exit code
        # once it has finished, None while it has not.
        state = "running" if sandbox.poll() is None else "finished"
    except Exception as exc:
        # from_id() above succeeded, so the sandbox is reachable — degrade
        # to "running" rather than failing: a hard failure here would make
        # the caller recreate + re-upload a perfectly live sandbox every
        # iteration.
        print(
            "floo info: poll failed, assuming running: %s" % exc,
            file=sys.stderr,
        )
        state = "running"
    _emit({"ok": True, "sandbox_id": args.sandbox_id, "state": state})


def cmd_exec(args):
    _require_sdk()
    command = list(args.command)
    if command and command[0] == "--":
        command = command[1:]
    if not command:
        _die("exec: no command given (use: exec --sandbox-id ID -- cmd args...)", 2)
    sandbox = _connect(args.sandbox_id)
    try:
        proc = sandbox.exec(*command, workdir=args.cwd)
        # Stream remote output through. NOT _die() on failure: exec's stdout
        # carries the streamed remote output (it becomes Ralph's claude
        # output file), so errors must stay on stderr.
        for chunk in proc.stdout:
            sys.stdout.write(chunk)
            sys.stdout.flush()
        for chunk in proc.stderr:
            sys.stderr.write(chunk)
            sys.stderr.flush()
        code = proc.wait()
    except Exception as exc:
        print("floo exec failed: %s" % exc, file=sys.stderr)
        sys.exit(1)
    sys.exit(code if code is not None else 0)


def cmd_upload(args):
    _require_sdk()
    data = sys.stdin.buffer.read()
    if not data:
        _die("upload: no tar data on stdin")
    sandbox = _connect(args.sandbox_id)
    marker = _sync_marker(args.dest)
    try:
        sandbox.filesystem.write_bytes(data, UPLOAD_STAGING)
        _run(
            sandbox,
            "mkdir -p {dest} && tar -xzf {staging} -C {dest} && rm -f {staging} && touch {marker}".format(
                dest=shlex.quote(args.dest),
                staging=shlex.quote(UPLOAD_STAGING),
                marker=shlex.quote(marker),
            ),
        )
    except Exception as exc:
        _die("upload failed: %s" % exc)
    _emit({"ok": True, "bytes": len(data)})


def cmd_download(args):
    _require_sdk()
    sandbox = _connect(args.sandbox_id)
    marker = _sync_marker(args.src)
    pending_marker = marker + ".pending"
    # Besides the changed files, every download carries a manifest of ALL
    # current workspace files (minus .git) so the host can delete files that
    # disappeared in the sandbox. The sandbox image is Linux/GNU.
    # Snapshot the scan start before enumerating files, but do not advance
    # the committed marker until the host acknowledges a successful
    # extraction. Files written while the archive is being built stay newer
    # than this pending marker and are therefore included by the next
    # download.
    script = (
        "touch {pending_marker} && cd {src} && "
        "if [ -f {marker} ]; then find . -type f -newer {marker} -print0; else : ; fi > {changed} && "
        "find . -type f ! -path './.git/*' > {manifest_staging} && "
        "tar -czf {staging} --null -T {changed} -C {manifest_dir} {manifest}"
    ).format(
        src=shlex.quote(args.src),
        marker=shlex.quote(marker),
        pending_marker=shlex.quote(pending_marker),
        changed=shlex.quote(CHANGED_LIST),
        staging=shlex.quote(DOWNLOAD_STAGING),
        manifest_staging=shlex.quote(MANIFEST_STAGING),
        manifest_dir=shlex.quote(os.path.dirname(MANIFEST_STAGING)),
        manifest=shlex.quote(MANIFEST_NAME),
    )
    try:
        _run(sandbox, script)
        data = sandbox.filesystem.read_bytes(DOWNLOAD_STAGING)
    except Exception as exc:
        # NOT _die(): download's stdout carries raw tar bytes; JSON on
        # stdout would corrupt the archive. Errors must stay on stderr.
        print("floo download failed: %s" % exc, file=sys.stderr)
        sys.exit(1)
    sys.stdout.buffer.write(bytes(data))
    sys.stdout.buffer.flush()


def cmd_ack_download(args):
    _require_sdk()
    sandbox = _connect(args.sandbox_id)
    marker = _sync_marker(args.src)
    pending_marker = marker + ".pending"
    try:
        _run(
            sandbox,
            "if [ -f %s ]; then mv -f %s %s; fi && rm -f %s %s %s"
            % (
                shlex.quote(pending_marker),
                shlex.quote(pending_marker),
                shlex.quote(marker),
                shlex.quote(DOWNLOAD_STAGING),
                shlex.quote(CHANGED_LIST),
                shlex.quote(MANIFEST_STAGING),
            ),
        )
    except Exception as exc:
        _die("ack-download failed: %s" % exc)
    _emit({"ok": True})


def cmd_write_file(args):
    _require_sdk()
    data = sys.stdin.buffer.read()
    sandbox = _connect(args.sandbox_id)
    try:
        parent = os.path.dirname(args.path)
        if parent:
            _run(sandbox, "mkdir -p %s" % shlex.quote(parent))
        sandbox.filesystem.write_bytes(data, args.path)
        if args.mode:
            _run(
                sandbox,
                "chmod %s %s" % (shlex.quote(args.mode), shlex.quote(args.path)),
            )
    except Exception as exc:
        _die("write-file failed for %s: %s" % (args.path, exc))
    _emit({"ok": True, "path": args.path})


def cmd_kill(args):
    _require_sdk()
    try:
        sandbox = Sandbox.from_id(args.sandbox_id)
        sandbox.terminate()
    except Exception as exc:
        # Only an already-dead/expired sandbox counts as killed
        # (idempotent). Auth/network/API failures must propagate —
        # reporting them as success would leave a sandbox running (and
        # billing) silently.
        name = type(exc).__name__
        if "NotFound" in name or "404" in str(exc):
            _emit({"ok": True, "note": "sandbox already gone"})
            return
        _die("kill failed for %s: %s" % (args.sandbox_id, exc))
    _emit({"ok": True})


def build_parser():
    parser = argparse.ArgumentParser(prog="floo_helper", description=__doc__)
    sub = parser.add_subparsers(dest="subcommand", required=True)

    sub.add_parser("check").set_defaults(func=cmd_check)

    p = sub.add_parser("create")
    p.add_argument("--app", default="ralph-claude-code")
    p.add_argument("--timeout", type=int, default=3600)
    p.set_defaults(func=cmd_create)

    p = sub.add_parser("connect")
    p.add_argument("--sandbox-id", required=True)
    p.set_defaults(func=cmd_connect)

    p = sub.add_parser("info")
    p.add_argument("--sandbox-id", required=True)
    p.set_defaults(func=cmd_info)

    p = sub.add_parser("exec")
    p.add_argument("--sandbox-id", required=True)
    p.add_argument("--cwd", default=None)
    p.add_argument("command", nargs=argparse.REMAINDER)
    p.set_defaults(func=cmd_exec)

    p = sub.add_parser("upload")
    p.add_argument("--sandbox-id", required=True)
    p.add_argument("--dest", required=True)
    p.set_defaults(func=cmd_upload)

    p = sub.add_parser("download")
    p.add_argument("--sandbox-id", required=True)
    p.add_argument("--src", required=True)
    p.set_defaults(func=cmd_download)

    p = sub.add_parser("ack-download")
    p.add_argument("--sandbox-id", required=True)
    p.add_argument("--src", required=True)
    p.set_defaults(func=cmd_ack_download)

    p = sub.add_parser("write-file")
    p.add_argument("--sandbox-id", required=True)
    p.add_argument("--path", required=True)
    p.add_argument("--mode", default="")
    p.set_defaults(func=cmd_write_file)

    p = sub.add_parser("kill")
    p.add_argument("--sandbox-id", required=True)
    p.set_defaults(func=cmd_kill)

    return parser


def main():
    args = build_parser().parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
