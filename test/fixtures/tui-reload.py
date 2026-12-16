"""Run the Pi reload scenario on a controlling terminal (Python stdlib only)."""
import errno
import os
import select
import signal
import struct
import sys
import time

try:
    import fcntl
    import pty
    import termios
except ImportError:
    sys.exit(77)


def expect(fd, marker, deadline, failure=None):
    output = b""
    markers = marker if isinstance(marker, tuple) else (marker,)
    while not all(item in output for item in markers) and (failure is None or failure not in output):
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
            break
        try:
            chunk = os.read(fd, 16384)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break  # Linux PTY EOF
        if not chunk:
            break
        output = (output + chunk)[-65536:]
    if not all(item in output for item in markers):
        raise RuntimeError(f"expected {marker!r}, last terminal output: {output[-3000:]!r}")


def terminate(signum, frame):
    # execFile's outer timeout uses SIGTERM. Unwind through PTY cleanup.
    raise SystemExit(128 + signum)


def main():
    compact = os.environ.get('PI_TEST_PANEL')
    rows, cols = map(int, (compact or '40x140').split('x'))
    try:
        pid, fd = pty.fork()
    except (AttributeError, OSError) as error:
        if isinstance(error, AttributeError) or error.errno in {errno.ENOSYS, errno.ENODEV, errno.EPERM, errno.EACCES}:
            sys.exit(77)
        raise
    if pid == 0:
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        os.execv(sys.argv[1], sys.argv[1:])

    deadline = time.monotonic() + 30
    try:
        signal.signal(signal.SIGTERM, terminate)
        if compact:
            expect(fd, b'ui-ready', deadline)
            os.write(fd, b'/proxy\r')
            expect(fd, b'1/7', deadline)
            os.write(fd, b'jj\r')
            expect(fd, (b'407', b'PgUp', b'1/'), deadline)
            os.write(fd, b'\x1b[6~')
            expect(fd, b'2/', deadline)
            os.write(fd, b'\x1b[5~')
            expect(fd, (b'407', b'1/'), deadline)
            os.write(fd, b'j\r')
            expect(fd, b'3/7', deadline)
            return
        expect(fd, b"reload test ready", deadline)
        os.write(fd, b"/observe startup\r")
        expect(fd, b"probe finished startup", deadline)
        os.write(fd, b"/reload\r")
        # Pi 1.7 prints this only after applyRuntimeSettings replaces the dispatcher.
        expect(fd, b"Reloaded keybindings", deadline)
        os.kill(pid, signal.SIGUSR2)
        expect(fd, b"probe finished idle", deadline)
        os.write(fd, b"/observe command\r")
        expect(fd, b"probe finished command", deadline)
        os.write(fd, b"/clear-binding\r")
        expect(fd, b"Reloaded keybindings", deadline)
        os.write(fd, b"/check-unbound-model\r")
        expect(fd, b"unbound model replied", deadline, failure=b"unbound model failed")
    finally:
        os.close(fd)
        # Reap the PTY session, including children, even on a failed expectation.
        try:
            os.killpg(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        os.waitpid(pid, 0)


if __name__ == "__main__":
    main()
