"""Supervise the opt-in lock around one full development check."""

import os
from pathlib import Path
import signal
import stat
import sys
import tempfile


def raise_dir_error(error):
    raise error


def verify_output_tree(path):
    for folder, directories, files in os.walk(path, onerror=raise_dir_error, followlinks=False):
        for name in (*directories, *files):
            entry = Path(folder) / name
            info = entry.lstat()
            if (name.casefold() == ".git" or stat.S_ISLNK(info.st_mode)
                    or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                raise ValueError(f"Redirected output or Git checkout in target: {entry}")


def main(args):
    if sys.platform == "win32":
        import check_target_lock_windows as backend
    elif sys.platform == "linux":
        import check_target_lock_linux as backend
    else:
        raise ValueError("The target lock requires native Windows or Linux")

    split = args.index("--")
    if split not in (2, 3) or split + 1 >= len(args):
        raise ValueError("Expected a root, one or two targets and a command after --")
    requested_root = Path(args[0])
    requested_targets = list(map(Path, args[1:split]))
    command = args[split + 1:]
    temp = Path(tempfile.gettempdir()).resolve(strict=True)

    def layout():
        root, identity = backend.verified_directory(requested_root)
        if root == temp or not root.is_relative_to(temp):
            raise ValueError(f"Use a dedicated directory under the local temporary directory: {root}")
        if any(os.path.lexists(parent / ".git") for parent in (root, *root.parents)):
            raise ValueError(f"Target lock storage is inside a Git checkout: {root}")
        targets = [backend.verified_directory(path) for path in requested_targets]
        for path, _ in targets:
            if path.parent != root or os.path.lexists(path / ".git"):
                raise ValueError(f"Use an existing, direct output directory of {root}: {path}")
        if sys.platform == "linux":
            backend.verify_storage(temp, root, identity, targets)
        return identity, targets

    env = os.environ.copy()
    env.pop("LASTERM_CHECK_TARGET_LOCK_ROOT", None)
    env.pop("LASTERM_CHECK_DESKTOP_BUILD_DIR", None)
    if env.get("CARGO_BUILD_BUILD_DIR") or env.get("CARGO_BUILD_TARGET_DIR"):
        raise ValueError("Unset CARGO_BUILD_BUILD_DIR and CARGO_BUILD_TARGET_DIR for the target lock")
    identity, targets = layout()
    primary = targets[0][0].as_posix()
    env.update(LASTERM_CARGO_TARGET_DIR=primary, CARGO_TARGET_DIR=primary,
               CARGO_BUILD_BUILD_DIR=primary)
    if len(targets) == 2:
        desktop = targets[1][0].as_posix()
        env.update(LASTERM_DESKTOP_CARGO_TARGET_DIR=desktop, LASTERM_CHECK_DESKTOP_BUILD_DIR=desktop)

    def verify():
        if layout() != (identity, targets):
            raise ValueError("Target identity changed while waiting for the lock")
        for path, _ in targets:
            verify_output_tree(path)

    interrupted = False

    def interrupt(_signum, _frame):
        nonlocal interrupted
        interrupted = True

    signal.signal(signal.SIGINT, interrupt)
    signal.signal(signal.SIGTERM, interrupt)
    if sys.platform == "win32":
        signal.signal(signal.SIGBREAK, interrupt)
    status = backend.run(targets, command, env, lambda: interrupted, verify, timeout=30)
    if status == 130 and interrupted:
        print("check target lock: interrupted; target locks released", file=sys.stderr, flush=True)
    return status


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except TimeoutError as error:
        print(f"check target lock: {error}", file=sys.stderr)
        sys.exit(75)
    except (OSError, ValueError) as error:
        print(f"check target lock: {error}", file=sys.stderr)
        sys.exit(2)
