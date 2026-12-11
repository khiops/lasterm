"""Use real child processes to test directory lock lifetime."""

import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


LOCK = Path(__file__).with_name("check_target_lock.py")


@unittest.skipUnless(sys.platform == "linux", "Requires Linux descendant supervision")
class CheckTargetLockTests(unittest.TestCase):
    def setUp(self):
        area = tempfile.TemporaryDirectory(prefix="lasterm-lock-test-")
        self.addCleanup(area.cleanup)
        self.root = Path(area.name).resolve()
        paths = [self.root / name for name in ("left", "right")]
        for path in paths:
            path.mkdir()
        self.earlier, self.shared = sorted(paths, key=lambda path: path.stat().st_ino)
        self.env = {key: value for key, value in os.environ.items()
                    if not key.startswith(("CARGO_", "LASTERM_"))}

    def start(self, name, targets, script, *args):
        log = self.root / f"{name}.log"
        with log.open("wb") as stream:
            process = subprocess.Popen(
                [sys.executable, "-B", LOCK, self.root, *targets, "--",
                 sys.executable, "-B", "-c", script, *args],
                stdout=stream, stderr=subprocess.STDOUT, env=self.env,
            )
        self.addCleanup(self.finish, process)
        return process, log

    @staticmethod
    def finish(process):
        if process.poll() is None:
            process.send_signal(signal.SIGTERM)
            process.wait(12)

    def observe(self, predicate, log):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.01)
        self.fail(log.read_text())

    def test_waiter_releases_partial_lock_and_interrupt_reaps_detached_writer(self):
        receipt = self.root / "detached"
        writer = (
            "import os,signal,sys,time; from pathlib import Path; "
            "signal.signal(signal.SIGTERM,signal.SIG_IGN); "
            "Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(20)"
        )
        # A detached child closes the lock descriptors. Its immediate parent
        # exits, so only the launcher's descendant tracking can keep A locked.
        launch = (
            "import subprocess,sys; "
            "subprocess.Popen([sys.executable,'-c',sys.argv[1],sys.argv[2]],"
            "start_new_session=True,close_fds=True)"
        )
        a, a_log = self.start("a", [self.shared], launch, writer, receipt)
        self.observe(lambda: receipt.is_file() and bool(receipt.read_text()), a_log)
        pid = int(receipt.read_text())
        b, b_log = self.start("b", [self.earlier, self.shared],
                              "import sys; from pathlib import Path; "
                              "assert not Path('/proc',sys.argv[1]).exists()", str(pid))
        self.observe(lambda: "waiting for target" in b_log.read_text(), b_log)
        free, free_log = self.start("free", [self.earlier], "print('independent target')")
        self.assertEqual(free.wait(8), 0, free_log.read_text())
        self.assertIn("independent target", free_log.read_text())
        self.assertIsNone(b.poll(), b_log.read_text())
        a.send_signal(signal.SIGINT)
        self.assertEqual(a.wait(8), 130, a_log.read_text())
        self.assertEqual(b.wait(8), 0, b_log.read_text())
        self.assertFalse(Path("/proc", str(pid)).exists())

    def test_redirected_output_is_rejected_before_start(self):
        (self.shared / "release").symlink_to(self.earlier, target_is_directory=True)
        process, log = self.start("redirect", [self.shared], "print('started')")
        self.assertEqual(process.wait(8), 2, log.read_text())
        self.assertIn("Redirected output", log.read_text())
        self.assertNotIn("started", log.read_text())

    def test_denied_signal_waits_for_child_exit(self):
        import check_target_lock_linux as backend

        children = backend.children_file()
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.35)"])
        self.addCleanup(self.finish, child)
        with patch.object(backend.os, "kill", side_effect=PermissionError("fixture")) as denied:
            backend.stop_children(child, children)
        denied.assert_called()
        self.assertEqual(child.returncode, 0)


if __name__ == "__main__":
    unittest.main()
