#!/usr/bin/env python3
"""Member-only network/version boundary before loading the unchanged sidecar."""
import ctypes, errno, importlib.metadata, runpy, socket, sys

def network_guard():
    # No dependency install or permissive fallback: this Linux library is mandatory.
    lib=ctypes.CDLL('libseccomp.so.2',use_errno=True)
    lib.seccomp_init.argtypes=[ctypes.c_uint32];lib.seccomp_init.restype=ctypes.c_void_p
    lib.seccomp_syscall_resolve_name.argtypes=[ctypes.c_char_p];lib.seccomp_syscall_resolve_name.restype=ctypes.c_int
    lib.seccomp_rule_add.argtypes=[ctypes.c_void_p,ctypes.c_uint32,ctypes.c_int,ctypes.c_uint];lib.seccomp_rule_add.restype=ctypes.c_int
    lib.seccomp_load.argtypes=[ctypes.c_void_p];lib.seccomp_load.restype=ctypes.c_int
    lib.seccomp_release.argtypes=[ctypes.c_void_p]
    context=lib.seccomp_init(0x7fff0000)
    if not context: raise RuntimeError('offline_guard_unavailable')
    try:
        for name in (b'connect',b'sendto',b'sendmsg',b'sendmmsg'):
            syscall=lib.seccomp_syscall_resolve_name(name)
            if syscall<0 or lib.seccomp_rule_add(context,0x00050000|errno.EACCES,syscall,0)!=0:raise RuntimeError('offline_guard_unavailable')
        if lib.seccomp_load(context)!=0:raise RuntimeError('offline_guard_unavailable')
    finally:lib.seccomp_release(context)

def verify_versions(version=importlib.metadata.version):
    if version('paddleocr')!='3.7.0':raise RuntimeError('engine_version_mismatch')
    try:runtime=version('paddlepaddle-gpu')
    except importlib.metadata.PackageNotFoundError:runtime=version('paddlepaddle')
    if runtime!='3.3.1':raise RuntimeError('engine_version_mismatch')

def self_check():
    with socket.socket() as probe:
        try:probe.connect(('127.0.0.1',9))
        except OSError as error:
            if error.errno!=errno.EACCES:raise RuntimeError('offline_guard_unavailable')
        else:raise RuntimeError('offline_guard_unavailable')

def cyrillic_model():
    """Optional official PaddleX cache entry. Never invoke the model downloader."""
    import hashlib
    from pathlib import Path
    model = Path.home() / '.paddlex' / 'official_models' / 'cyrillic_PP-OCRv5_mobile_rec'
    pins = {
        'inference.pdiparams': '434dc9fa2a99fa3653e08f8cf793ae56be7dd41c35c4980e6255147cc02bbc80',
        'inference.json': '5d90f1bfca52d80c01de176c5238fae2459995a99ff1dbfe5319ab4ed1735df2',
        'inference.yml': '5c76cc91fa98410178a09f498db10050d0ec1634a660053d3005ab7be581f501',
    }
    for name, digest in pins.items():
        path = model / name
        if not path.is_file() or path.stat().st_size > 8_000_000 or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError('model_version_mismatch')
    return model


def recognize_image(page, cyrillic=False):
    """Read a single in-memory page or a previously segmented column."""
    import hashlib, json, os
    from pathlib import Path
    model = Path(sys.prefix).parent / 'models' / 'PP-OCRv6_small_rec'
    pins = {
        'inference.pdiparams': '406e1e689c9a7fbb04178007a3fe10cf852afe7bf8bb3bc6dbb9d532b13bd907',
        'inference.json': 'f0bf53c853937a917affdd74467472167727f8ab0f0f7bded01c4a16c27e46e6',
        'inference.yml': 'ab078671bb49f06228eadccd34f1bb501e157f7a047095ffb943ba81512c77d1',
    }
    if cyrillic:
        model = cyrillic_model()
    else:
        for name, digest in pins.items():
            if hashlib.sha256((model / name).read_bytes()).hexdigest() != digest:
                raise ValueError('model_version_mismatch')
    if page:
        detector = Path(sys.prefix).parent / 'models' / 'PP-OCRv6_small_det'
        for name, digest in {
            'inference.json': '89240f689a4a77aad75ef55a8df0a15c8e1d4980a327d17e58f24bbadde5aeab',
            'inference.pdiparams': '5043d4ccc8d63402ccea8feefcee4db57077431a873e78d2191836a178a492da',
            'inference.yml': '193f435274bf9f0b5f71a929bbfbcf148282df7e633b34e7c373e8f44741b516',
        }.items():
            if hashlib.sha256((detector / name).read_bytes()).hexdigest() != digest:
                raise ValueError('model_version_mismatch')
    os.environ['PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK'] = 'True'
    os.environ['OMP_NUM_THREADS'] = '1'
    import cv2, numpy
    from paddleocr import TextRecognition
    data = sys.stdin.buffer.read(8 * 1024 * 1024 + 1)
    if len(data) > 8 * 1024 * 1024 or not data.startswith(b'\x89PNG\r\n\x1a\n'):
        raise ValueError('invalid_column')
    if page and (len(data) > 2 * 1024 * 1024 or not 0 < int.from_bytes(data[16:20], 'big') <= 2000
                 or not 0 < int.from_bytes(data[20:24], 'big') <= 2800):
        raise ValueError('invalid_frame')
    image = cv2.imdecode(numpy.frombuffer(data, dtype=numpy.uint8), cv2.IMREAD_COLOR)
    if page:
        from paddleocr import PaddleOCR
        engine = PaddleOCR(text_detection_model_name=detector.name, text_detection_model_dir=str(detector),
                           text_recognition_model_name=model.name, text_recognition_model_dir=str(model),
                           use_doc_orientation_classify=False, use_doc_unwarping=False, use_textline_orientation=False,
                           device='cpu', enable_mkldnn=False, cpu_threads=2)
        result = next(iter(engine.predict(image))).json['res']
        rows = [[text, box, score] for text, box, score in zip(
            result['rec_texts'], result['rec_boxes'], result['rec_scores'], strict=True) if text.strip()]
        if len(rows) > 512:
            raise ValueError('too_many_lines')
        print(json.dumps({'rows': rows}, allow_nan=False), flush=True)
        return
    engine = TextRecognition(model_name=model.name, model_dir=str(model), device='cpu', enable_mkldnn=False, cpu_threads=2)
    result = next(iter(engine.predict(image)))
    print(json.dumps({'text': result['rec_text']}), flush=True)


def main():
    try:
        network_guard();self_check();verify_versions()
        if sys.argv[1:]==['--self-check']:
            print('{"networkGuard":"pass","versionGuard":"pass"}',flush=True);return 0
        if sys.argv[1:] == ['--check-cyrillic']:
            cyrillic_model()
            print('ready', flush=True)
            return 0
        if sys.argv[1:] in (['--column'], ['--page'], ['--page-cyrillic']):
            recognize_image(sys.argv[1] != '--column', sys.argv[1] == '--page-cyrillic')
            return 0
        if len(sys.argv)<2:return 20
        sys.argv=sys.argv[1:]
        runpy.run_path(sys.argv[0],run_name='__main__')
        return 0
    except Exception:
        # Deliberately exclude exception text, file paths, environment and document content.
        sys.stderr.write('member_engine_preflight_failed\n');return 20

if __name__=='__main__':raise SystemExit(main())
