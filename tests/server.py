"""Loopback test bridge to the real Rust actor. Never bundled or used by the app."""
import atexit
import http.server
import json
import os
from pathlib import Path
import subprocess
import signal
import threading
import tempfile

root = Path(__file__).resolve().parent.parent
target_dir = Path(os.environ.get('CARGO_TARGET_DIR', str(root / 'target')))
if not target_dir.is_absolute():
    target_dir = root / target_dir
driver_override = os.environ.get('JOTMORI_TEST_DRIVER_BIN')
if driver_override:
    exe = Path(driver_override)
else:
    subprocess.run(['cargo', 'build', '-p', 'notes-core', '--example', 'test_driver', '--locked'], cwd=root, check=True)
    exe = target_dir / 'debug/examples/test_driver'
    if os.name == 'nt' and not exe.exists() and exe.with_suffix('.exe').exists():
        exe = exe.with_suffix('.exe')
folder = tempfile.TemporaryDirectory(prefix='suishouji-ui-')
lock = threading.Lock()
driver = None
closing = False

def start():
    global driver
    driver = subprocess.Popen([str(exe), str(Path(folder.name) / 'notes.db')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

def stop():
    global driver
    if driver:
        if driver.poll() is None:
            driver.terminate()
            try:
                driver.wait(timeout=5)
            except subprocess.TimeoutExpired:
                driver.kill()
                driver.wait()
        for pipe in (driver.stdin, driver.stdout):
            if pipe:
                try:
                    pipe.close()
                except OSError:
                    pass
        driver = None

def cleanup():
    global closing
    with lock:
        closing = True
        stop()
        folder.cleanup()

def exit_on_signal(signum, frame):
    raise SystemExit(0)

atexit.register(cleanup)
signal.signal(signal.SIGTERM, exit_on_signal)
signal.signal(signal.SIGINT, exit_on_signal)
start()

class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    disable_nagle_algorithm = True

    def do_GET(self):
        if self.path != '/__test/health':
            self.send_error(404)
            return
        body = b'ready'
        self.send_response(200)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Connection', 'close')
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path not in ['/__test/data', '/__test/control']:
            self.send_error(404)
            return
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if length > 10_000_000:
                self.send_error(413)
                return
            value = json.loads(self.rfile.read(length))
            with lock:
                if closing:
                    return
                if self.path == '/__test/control' and value.get('control') in ['reset', 'restart']:
                    stop()
                    if value['control'] == 'reset':
                        for file in Path(folder.name).glob('notes.db*'):
                            file.unlink()
                    start()
                    result = {'ok': True, 'value': None}
                else:
                    driver.stdin.write(json.dumps(value, ensure_ascii=False) + '\n')
                    driver.stdin.flush()
                    result = json.loads(driver.stdout.readline())
            body = json.dumps(result, ensure_ascii=False).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Connection', 'close')
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as error:
            self.send_error(500, str(error))

    def log_message(self, *_):
        pass

class Server(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

with Server(('127.0.0.1', int(os.environ.get('JOTMORI_TEST_BRIDGE_PORT', '1421'))), Handler) as server:
    server.serve_forever()
