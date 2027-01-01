"""One persistent local vision process, independent of the language model."""
import base64
import json
from pathlib import Path
import select
import subprocess
import threading

root=Path(__file__).resolve().parent
lock=threading.Lock()
worker=None

def inspect(frame):
    global worker
    if not lock.acquire(False):
        return 503,{"error":"Camera analysis busy"}
    try:
        if worker is None or worker.poll() is not None:
            interpreter=(root/"vision-python").read_text().strip()
            worker=subprocess.Popen([interpreter,"-E","-P","-u",str(root/"outdoor.py")],
                                    stdin=subprocess.PIPE,stdout=subprocess.PIPE,cwd=root)
        worker.stdin.write(base64.b64encode(frame)+b"\n")
        worker.stdin.flush()
        if not select.select([worker.stdout],[],[],20)[0]:
            raise TimeoutError()
        result=json.loads(worker.stdout.readline(16384))
        return (200 if "objects" in result else 422),result
    except (OSError,ValueError):
        if worker is not None:
            worker.kill()
            worker.wait()
            worker=None
        return 503,{"error":"Outdoor models unavailable"}
    finally:
        lock.release()
