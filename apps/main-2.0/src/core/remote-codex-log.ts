/** Python 3.8+ reader shared by remote discovery, message paging and full hydration. */
export const REMOTE_CODEX_LOG_PY = String.raw`import io
import shutil
import subprocess
from contextlib import contextmanager
from functools import lru_cache

class CodexLogError(Exception):
  pass

def python_zstd_reader(raw, module):
  # stream_reader can return EOF on a truncated frame. The per-frame decoder
  # exposes both the end marker and any bytes belonging to the next frame.
  class Reader(io.RawIOBase):
    def __init__(self):
      self.decoder = module.ZstdDecompressor().decompressobj()
      self.tail = b""
      self.pending = memoryview(b"")

    def readable(self):
      return True

    def readinto(self, target):
      while not self.pending:
        data = self.tail or raw.read(1024)
        if not data:
          if self.decoder is not None:
            raise CodexLogError("invalid-frame")
          return 0
        if self.decoder is None:
          self.decoder = module.ZstdDecompressor().decompressobj()
        self.pending = memoryview(self.decoder.decompress(data))
        self.tail = self.decoder.unused_data
        if self.decoder.eof:
          self.decoder = None
      size = min(len(target), len(self.pending))
      target[:size] = self.pending[:size]
      self.pending = self.pending[size:]
      return size

  return io.BufferedReader(Reader())

@lru_cache(maxsize=1)
def libzstd_api():
  import ctypes as c
  from ctypes.util import find_library
  try:
    name = find_library("zstd") or find_library("libzstd")
    if not name:
      raise OSError()
    lib = c.CDLL(name)
  except OSError:
    raise CodexLogError("decoder-unavailable")

  class Buffer(c.Structure):
    _fields_ = [("data", c.c_void_p), ("size", c.c_size_t), ("pos", c.c_size_t)]

  lib.ZSTD_createDStream.argtypes = []
  lib.ZSTD_createDStream.restype = c.c_void_p
  lib.ZSTD_initDStream.argtypes = [c.c_void_p]
  lib.ZSTD_initDStream.restype = c.c_size_t
  lib.ZSTD_decompressStream.argtypes = [c.c_void_p, c.POINTER(Buffer), c.POINTER(Buffer)]
  lib.ZSTD_decompressStream.restype = c.c_size_t
  lib.ZSTD_isError.argtypes = [c.c_size_t]
  lib.ZSTD_freeDStream.argtypes = [c.c_void_p]
  lib.ZSTD_freeDStream.restype = c.c_size_t
  return c, lib, Buffer

def libzstd_reader(raw):
  c, lib, Buffer = libzstd_api()
  class Reader(io.RawIOBase):
    def __init__(self):
      self.ctx = lib.ZSTD_createDStream()
      if not self.ctx or lib.ZSTD_isError(lib.ZSTD_initDStream(self.ctx)):
        self.close()
        raise CodexLogError("invalid-frame")
      self.input = Buffer()
      self.remaining = 1

    def readable(self):
      return True

    def readinto(self, target):
      address = (c.c_char * len(target)).from_buffer(target)
      out = Buffer(c.addressof(address), len(target), 0)
      while not out.pos:
        if self.input.pos == self.input.size:
          data = raw.read(65536)
          self.chunk = c.create_string_buffer(data)
          self.input = Buffer(c.addressof(self.chunk), len(data), 0)
          if not data and self.remaining == 0:
            return 0
        self.remaining = lib.ZSTD_decompressStream(self.ctx, c.byref(out), c.byref(self.input))
        if lib.ZSTD_isError(self.remaining) or (not self.input.size and not out.pos and self.remaining):
          raise CodexLogError("invalid-frame")
      return out.pos

    def close(self):
      if self.ctx:
        lib.ZSTD_freeDStream(self.ctx)
        self.ctx = None
      super().close()

  return io.BufferedReader(Reader())

def codex_path(path):
  if path.suffix == ".jsonl" and not path.exists():
    sibling = Path(str(path) + ".zst")
    if sibling.is_file():
      return sibling
  return path

@contextmanager
def open_codex_bytes(path, header_only=False):
  if path.suffix != ".zst":
    with path.open("rb") as stream:
      yield stream
    return
  try:
    from compression import zstd
  except ImportError:
    zstd = None
  if zstd is not None:
    with zstd.open(path, "rb") as stream:
      yield stream
    return
  try:
    import zstandard
  except ImportError:
    zstandard = None
  if zstandard is not None:
    with path.open("rb") as raw, python_zstd_reader(raw, zstandard) as stream:
      yield stream
    return
  binary = shutil.which("zstd")
  if not binary:
    with path.open("rb") as raw, libzstd_reader(raw) as stream:
      yield stream
    return
  with subprocess.Popen([binary, "-qdc", "--", str(path)], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
    try:
      yield child.stdout
    except BaseException:
      child.kill()
      raise
    finally:
      child.stdout.close()
    if header_only and child.poll() is None:
      child.terminate()
    if child.wait() != 0 and not header_only:
      raise CodexLogError("invalid-frame")

def codex_record_id(row):
  if isinstance(row, dict):
    payload = row.get("payload")
    if row.get("type") == "session_meta" and isinstance(payload, dict):
      return payload.get("id")
    if not row.get("type") and isinstance(row.get("timestamp"), str):
      return row.get("id")
  return None

def is_codex_guardian_review_source(source):
  if isinstance(source, str):
    return source.strip().lower() == "guardian" or source == "guardian_review"
  if not isinstance(source, dict):
    return False
  subagent = source.get("subagent")
  if isinstance(subagent, str) and subagent.strip().lower() == "guardian":
    return True
  if isinstance(subagent, dict):
    other = subagent.get("other")
    if (isinstance(other, str) and other.strip().lower() == "guardian") or "guardian" in subagent:
      return True
  internal = source.get("internal")
  if isinstance(internal, str) and internal.strip().lower() == "guardian":
    return True
  if isinstance(internal, dict):
    other = internal.get("other")
    if (isinstance(other, str) and other.strip().lower() == "guardian") or "guardian" in internal:
      return True
  return False

def is_codex_guardian_meta(row):
  payload = row.get("payload")
  return row.get("type") == "session_meta" and isinstance(payload, dict) and (
    is_codex_guardian_review_source(payload.get("source")) or is_codex_guardian_review_source(payload.get("thread_source")))

def checked_codex_lines(stream, expected_id=None):
  found = False
  for line in stream:
    if expected_id:
      try:
        row = json.loads(line)
        identity = codex_record_id(row)
        if identity == expected_id and is_codex_guardian_meta(row):
          raise CodexLogError("excluded-session")
      except (ValueError, UnicodeError):
        identity = None
      if not found and isinstance(identity, str) and identity:
        if identity != expected_id:
          raise CodexLogError("session-id-mismatch")
        found = True
    yield line
  if expected_id and not found:
    raise CodexLogError("missing-session-id")`;
