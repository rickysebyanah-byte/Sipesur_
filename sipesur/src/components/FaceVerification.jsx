import { useState, useEffect, useRef, useCallback } from 'react';
import * as faceapi from '@vladmandic/face-api';

let modelsPromise = null;

/**
 * Muat model AI face-api sekali saja (dari /models lokal).
 */
async function loadFaceModels() {
  if (!modelsPromise) {
    modelsPromise = Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri('/models'),
      faceapi.nets.faceLandmark68TinyNet.loadFromUri('/models'),
      faceapi.nets.faceRecognitionNet.loadFromUri('/models'),
    ]);
  }
  return modelsPromise;
}

/**
 * Hitung Eye Aspect Ratio (EAR) untuk deteksi kedipan mata (Liveness Anti-Spoofing).
 */
function calcEAR(eye) {
  if (!eye || eye.length < 6) return 0.3;
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const v1 = dist(eye[1], eye[5]);
  const v2 = dist(eye[2], eye[4]);
  const h = dist(eye[0], eye[3]);
  return h > 0 ? (v1 + v2) / (2 * h) : 0.3;
}

function scoreFromDist(dist) {
  // Kurva kalibrasi ResNet-34 face-api.js:
  // dist <= 0.45 (sama) -> 67-100%, dist = 0.55 (batas cocok) -> 60%, dist >= 0.85 (beda orang) -> 0%
  if (dist <= 0) return 100;
  if (dist >= 0.85) return 0;
  if (dist <= 0.55) {
    return Math.round((100 - (dist / 0.55) * 40) * 10) / 10;
  }
  return Math.round(Math.max(0, 60 - ((dist - 0.55) / 0.3) * 60) * 10) / 10;
}

/**
 * Hitung rata-rata kecerahan video (0..255) untuk cek pencahayaan.
 */
function measureBrightness(video) {
  try {
    const c = document.createElement('canvas');
    c.width = 48;
    c.height = 36;
    const ctx = c.getContext('2d');
    ctx.drawImage(video, 0, 0, 48, 36);
    const data = ctx.getImageData(12, 6, 24, 24).data;
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) {
      sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }
    return sum / (data.length / 4);
  } catch {
    return 128;
  }
}

/**
 * Potong area wajah dari gambar (untuk tampilan perbandingan KTP vs Selfie).
 */
function cropFaceFromSource(source, box) {
  try {
    const padX = box.width * 0.22;
    const padY = box.height * 0.25;
    const sx = Math.max(0, box.x - padX);
    const sy = Math.max(0, box.y - padY);
    const sw = Math.min((source.naturalWidth || source.width) - sx, box.width + padX * 2);
    const sh = Math.min((source.naturalHeight || source.height) - sy, box.height + padY * 2);
    const c = document.createElement('canvas');
    c.width = 160;
    c.height = 160;
    const ctx = c.getContext('2d');
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, 160, 160);
    return c.toDataURL('image/jpeg', 0.9);
  } catch {
    return null;
  }
}

/**
 * Kompres gambar ke JPEG base64 agar hemat bandwidth & database.
 */
function compressImageFile(file, maxWidth = 840, quality = 0.86) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Gagal membaca file gambar'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('File bukan gambar yang valid'));
      img.onload = () => {
        const scale = Math.min(1, maxWidth / img.width);
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Komponen Biometrik Verifikasi Wajah Realistis (e-KYC)
 * - Overlay landmark wajah real-time + animasi scanline
 * - Multi-face guard (tolak jika >1 wajah), cek jarak, posisi tengah & pencahayaan
 * - Liveness detection adaptif (kedipan mata / senyum / gerak ringan)
 * - Perbandingan visual crop wajah KTP vs Selfie + skor kemiripan AI
 */
export default function FaceVerification({
  mode = 'enroll',
  initialKtp = null,
  initialSelfie = null,
  onComplete,
  onCancel,
  title,
}) {
  const [modelsReady, setModelsReady] = useState(false);
  const [modelError, setModelError] = useState('');

  // KTP state (mode enroll)
  const [ktpUrl, setKtpUrl] = useState(initialKtp || '');
  const [ktpFaceCrop, setKtpFaceCrop] = useState(null);
  const [ktpDesc, setKtpDesc] = useState(null);
  const [ktpStatus, setKtpStatus] = useState(initialKtp ? 'Foto KTP tersimpan' : '');
  const [ktpLoading, setKtpLoading] = useState(false);

  // Camera & Liveness state
  const videoRef = useRef(null);
  const overlayRef = useRef(null);
  const streamRef = useRef(null);
  const loopRef = useRef(null);
  const runningRef = useRef(false);
  const blinkStateRef = useRef({
    closed: false,
    blinked: false,
    baselineEar: 0,
    minEar: 1,
    initNoseX: null,
    initMouthW: null,
    frames: 0,
  });

  const [camActive, setCamActive] = useState(false);
  const [camError, setCamError] = useState('');
  const [faceDetected, setFaceDetected] = useState(false);
  const [qualityChecks, setQualityChecks] = useState({
    singleFace: false,
    goodSize: false,
    goodLight: true,
  });
  const [livenessOk, setLivenessOk] = useState(false);
  const [scanProgress, setScanProgress] = useState(0);
  const [statusHint, setStatusHint] = useState('Klik "Buka Kamera Wajah" untuk memulai pemindaian biometrik');

  // Result state
  const [selfieUrl, setSelfieUrl] = useState(initialSelfie || '');
  const [selfieFaceCrop, setSelfieFaceCrop] = useState(null);
  const [matchScore, setMatchScore] = useState(null);
  const [capturing, setCapturing] = useState(false);

  // Load AI models on mount
  useEffect(() => {
    let active = true;
    loadFaceModels()
      .then(() => {
        if (active) setModelsReady(true);
      })
      .catch((err) => {
        if (active) setModelError('Gagal memuat model AI deteksi wajah: ' + (err?.message || 'Unknown'));
      });
    return () => {
      active = false;
    };
  }, []);

  const stopCamera = useCallback(() => {
    runningRef.current = false;
    if (loopRef.current) {
      clearTimeout(loopRef.current);
      loopRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCamActive(false);
  }, []);

  useEffect(() => {
    return () => stopCamera();
  }, [stopCamera]);

  // Analisa wajah pada foto KTP (multi-ukuran agar foto KTP kecil tetap terbaca)
  const handleKtpUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setKtpLoading(true);
    setKtpStatus('Mendeteksi wajah pada foto e-KTP…');
    try {
      const dataUrl = await compressImageFile(file, 960, 0.88);
      setKtpUrl(dataUrl);

      if (modelsReady) {
        const img = new Image();
        img.src = dataUrl;
        await new Promise((res) => { img.onload = res; });

        let det = await faceapi
          .detectSingleFace(img, new faceapi.TinyFaceDetectorOptions({ inputSize: 512, scoreThreshold: 0.3 }))
          .withFaceLandmarks(true)
          .withFaceDescriptor();

        if (!det) {
          det = await faceapi
            .detectSingleFace(img, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.25 }))
            .withFaceLandmarks(true)
            .withFaceDescriptor();
        }

        if (det?.descriptor) {
          const descArr = Array.from(det.descriptor);
          setKtpDesc(descArr);
          setKtpFaceCrop(cropFaceFromSource(img, det.detection.box));
          setKtpStatus('✓ Wajah e-KTP terdeteksi & siap dicocokkan');
        } else {
          setKtpDesc(null);
          setKtpFaceCrop(null);
          setKtpStatus('⚠️ Foto KTP tersimpan, namun wajah di KTP kurang jelas/silau');
        }
      } else {
        setKtpStatus('✓ Foto KTP tersimpan');
      }
    } catch (err) {
      setKtpStatus('Gagal memproses foto KTP: ' + err.message);
    } finally {
      setKtpLoading(false);
    }
  };

  // Gambar landmark mesh real-time di atas video
  const drawLandmarksOverlay = (det, video, passed) => {
    const canvas = overlayRef.current;
    if (!canvas || !video) return;
    const w = video.videoWidth || 640;
    const h = video.videoHeight || 480;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    if (!det?.landmarks) return;

    const pts = det.landmarks.positions;
    ctx.fillStyle = passed ? '#34d399' : '#fbbf24';
    for (let i = 0; i < pts.length; i++) {
      // Mirror X agar sesuai tampilan cermin video
      const mx = w - pts[i].x;
      const my = pts[i].y;
      ctx.beginPath();
      ctx.arc(mx, my, 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  // Capture selfie + extract 128-d descriptor
  const captureSelfie = useCallback(
    async (passedLiveness) => {
      if (!videoRef.current || capturing) return;
      setCapturing(true);
      setScanProgress(90);
      setStatusHint('Mengambil foto & mengekstrak biometrik wajah…');
      try {
        const video = videoRef.current;
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth || 640;
        canvas.height = video.videoHeight || 480;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.88);

        const det = await faceapi
          .detectSingleFace(canvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.4 }))
          .withFaceLandmarks(true)
          .withFaceDescriptor();

        if (!det?.descriptor) {
          setStatusHint('⚠️ Wajah tidak terbaca jelas saat pengambilan foto. Silakan coba lagi.');
          setCapturing(false);
          return;
        }

        const descArr = Array.from(det.descriptor);
        let score = null;
        if (ktpDesc) {
          const dist = faceapi.euclideanDistance(ktpDesc, descArr);
          score = scoreFromDist(dist);
          setMatchScore(score);
        }

        setSelfieUrl(dataUrl);
        setSelfieFaceCrop(cropFaceFromSource(canvas, det.detection.box));
        setLivenessOk(Boolean(passedLiveness));
        setScanProgress(100);
        try {
          navigator.vibrate?.(100);
        } catch {
          // ignore
        }
        stopCamera();

        onComplete?.({
          foto_ktp: ktpUrl || null,
          foto_wajah: dataUrl,
          face_descriptor: descArr,
          face_match_score: score,
          liveness_passed: Boolean(passedLiveness),
        });
      } catch (err) {
        setStatusHint('Gagal memproses wajah: ' + (err?.message || 'Error'));
      } finally {
        setCapturing(false);
      }
    },
    [capturing, ktpDesc, ktpUrl, onComplete, stopCamera]
  );

  // Buka kamera & jalankan loop deteksi real-time
  const startCamera = async () => {
    setCamError('');
    setFaceDetected(false);
    setLivenessOk(false);
    setScanProgress(10);
    setQualityChecks({ singleFace: false, goodSize: false, goodLight: true });
    blinkStateRef.current = {
      closed: false,
      blinked: false,
      baselineEar: 0,
      minEar: 1,
      initNoseX: null,
      initMouthW: null,
      frames: 0,
    };

    if (!navigator.mediaDevices?.getUserMedia) {
      return setCamError('Browser atau perangkat Anda tidak mendukung akses kamera.');
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      streamRef.current = stream;
      runningRef.current = true;
      setCamActive(true);
      setStatusHint('Posisikan wajah di dalam bingkai oval…');

      setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch(() => {});
        }
      }, 80);

      const detectTick = async () => {
        if (!runningRef.current) return;
        const video = videoRef.current;
        if (video && video.readyState >= 2 && modelsReady) {
          try {
            const allDets = await faceapi
              .detectAllFaces(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.4 }))
              .withFaceLandmarks(true);

            const luma = measureBrightness(video);
            const goodLight = luma >= 45;

            if (!allDets || allDets.length === 0) {
              setFaceDetected(false);
              setQualityChecks({ singleFace: false, goodSize: false, goodLight });
              setScanProgress(15);
              drawLandmarksOverlay(null, video, false);
              setStatusHint(
                !goodLight
                  ? '💡 Pencahayaan terlalu gelap — cari tempat lebih terang'
                  : 'Wajah belum terdeteksi — posisikan wajah di tengah bingkai'
              );
            } else if (allDets.length > 1) {
              setFaceDetected(false);
              setQualityChecks({ singleFace: false, goodSize: false, goodLight });
              drawLandmarksOverlay(null, video, false);
              setStatusHint('⚠️ Terdeteksi lebih dari 1 wajah! Pastikan hanya Anda di depan kamera');
            } else {
              const det = allDets[0];
              const box = det.detection.box;
              const vw = video.videoWidth || 640;
              const goodSize = box.width >= vw * 0.18;

              setFaceDetected(true);
              setQualityChecks({ singleFace: true, goodSize, goodLight });
              drawLandmarksOverlay(det, video, livenessOk);

              if (!goodLight) {
                setStatusHint('💡 Pencahayaan agak gelap — hadapkan wajah ke sumber cahaya');
              } else if (!goodSize) {
                setScanProgress(35);
                setStatusHint('📏 Dekatkan sedikit wajah Anda ke kamera');
              } else {
                const st = blinkStateRef.current;
                st.frames += 1;

                const leftEye = det.landmarks.getLeftEye();
                const rightEye = det.landmarks.getRightEye();
                const ear = (calcEAR(leftEye) + calcEAR(rightEye)) / 2;

                if (ear > st.baselineEar) {
                  st.baselineEar = st.baselineEar ? st.baselineEar * 0.7 + ear * 0.3 : ear;
                } else if (st.frames <= 3 && !st.baselineEar) {
                  st.baselineEar = ear;
                }

                const nose = det.landmarks.getNose()?.[3];
                const mouth = det.landmarks.getMouth();
                const mouthW = mouth?.length >= 7 ? Math.hypot(mouth[6].x - mouth[0].x, mouth[6].y - mouth[0].y) : 0;
                if (st.frames === 2 && nose) {
                  st.initNoseX = nose.x;
                  st.initMouthW = mouthW;
                }

                const headMoved = st.initNoseX !== null && nose && Math.abs(nose.x - st.initNoseX) > 14;
                const smiled = st.initMouthW && mouthW > st.initMouthW * 1.12;

                if (!st.blinked) {
                  setScanProgress(Math.min(78, 45 + st.frames * 4));
                  const closeThreshold = Math.max(0.24, st.baselineEar * 0.85);
                  if (ear < closeThreshold) {
                    st.closed = true;
                    st.minEar = Math.min(st.minEar, ear);
                    setScanProgress(85);
                    setStatusHint('👁️ Kedipan terdeteksi! Buka mata kembali…');
                  } else if (st.closed && ear >= st.minEar + 0.025) {
                    st.blinked = true;
                    setLivenessOk(true);
                    setStatusHint('✓ Uji keaktifan lolos! Mengambil foto biometrik…');
                    runningRef.current = false;
                    captureSelfie(true);
                    return;
                  } else if (st.frames >= 6 && (headMoved || smiled)) {
                    st.blinked = true;
                    setLivenessOk(true);
                    setStatusHint('✓ Wajah aktif terverifikasi! Mengambil foto biometrik…');
                    runningRef.current = false;
                    captureSelfie(true);
                    return;
                  } else {
                    setStatusHint('✓ Posisi pas! Kedipkan mata 1x atau senyum/gerak ringan');
                  }
                }
              }
            }
          } catch {
            // Abaikan frame error sesaat
          }
        }
        if (runningRef.current) {
          loopRef.current = setTimeout(detectTick, 70);
        }
      };

      loopRef.current = setTimeout(detectTick, 250);
    } catch (err) {
      setCamError('Izin kamera ditolak atau kamera sedang dipakai aplikasi lain: ' + (err?.message || ''));
    }
  };

  const stepActive = selfieUrl ? 3 : camActive ? (faceDetected && qualityChecks.goodSize ? 2 : 1) : 0;

  return (
    <div className="rounded-xl border border-slate-200 border-l-4 border-l-[#c8a84b] bg-slate-50/90 p-4 space-y-4">
      {/* HEADER + STEPPER */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-bold uppercase tracking-wide text-[#1a3a5c] flex items-center gap-1.5">
            <span>🛡️</span>
            <span>{title || (mode === 'enroll' ? 'Verifikasi Identitas & Biometrik Wajah (e-KYC)' : 'Verifikasi Wajah Langsung (e-KYC)')}</span>
          </h3>
          <p className="text-[11px] text-slate-500 mt-0.5">
            {mode === 'enroll'
              ? 'Unggah foto e-KTP dan lakukan pemindaian wajah live dengan uji keaktifan untuk validasi identitas.'
              : 'Pemindaian wajah live untuk mencocokkan dengan profil biometrik pemilik akun.'}
          </p>
        </div>
        {!modelsReady && !modelError ? (
          <span className="text-[11px] px-2.5 py-1 rounded-full bg-amber-100 text-amber-900 font-semibold">
            ⏳ Memuat AI Biometrik…
          </span>
        ) : modelsReady ? (
          <span className="text-[11px] px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 font-semibold">
            ✓ AI Biometrik Aktif
          </span>
        ) : null}
      </div>

      {/* 3-STEP PROGRESS BAR */}
      <div className="grid grid-cols-3 gap-2 text-[11px]">
        {[
          { n: 1, label: 'Deteksi Wajah' },
          { n: 2, label: 'Uji Keaktifan' },
          { n: 3, label: 'Pencocokan AI' },
        ].map((s) => {
          const done = stepActive > s.n || (s.n === 3 && Boolean(selfieUrl));
          const active = stepActive === s.n;
          return (
            <div
              key={s.n}
              className={`rounded-lg px-2.5 py-1.5 border font-semibold flex items-center gap-1.5 ${
                done
                  ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                  : active
                  ? 'bg-[#1a3a5c] border-[#1a3a5c] text-white'
                  : 'bg-white border-slate-200 text-slate-400'
              }`}
            >
              <span>{done ? '✓' : s.n}.</span>
              <span className="truncate">{s.label}</span>
            </div>
          );
        })}
      </div>

      {modelError && (
        <div className="rounded-lg bg-rose-50 border border-rose-200 p-2.5 text-xs text-rose-800">
          {modelError}
        </div>
      )}

      <div className={`grid gap-4 ${mode === 'enroll' ? 'md:grid-cols-2' : 'grid-cols-1'}`}>
        {/* KOLOM KTP (khusus mode enroll) */}
        {mode === 'enroll' && (
          <div className="bg-white rounded-xl border border-slate-200 p-3.5 space-y-2.5">
            <div className="text-xs font-bold text-slate-800">1. Foto e-KTP Asli</div>
            <label className="block cursor-pointer rounded-lg border-2 border-dashed border-slate-300 hover:border-[#1a3a5c] bg-slate-50 p-3 text-center transition-colors">
              {ktpUrl ? (
                <img src={ktpUrl} alt="Pratinjau KTP" className="mx-auto max-h-40 rounded-lg object-contain" />
              ) : (
                <div className="py-5 text-xs text-slate-500 space-y-1">
                  <div className="text-2xl">🪪</div>
                  <div className="font-semibold text-[#1a3a5c]">Klik untuk unggah Foto KTP</div>
                  <div className="text-[11px]">Format JPG/PNG, pastikan foto wajah di KTP tidak buram/silau</div>
                </div>
              )}
              <input type="file" accept="image/*" className="hidden" onChange={handleKtpUpload} disabled={ktpLoading} />
            </label>
            {ktpStatus && (
              <p className={`text-[11px] font-medium ${ktpStatus.startsWith('✓') ? 'text-emerald-700' : ktpStatus.startsWith('⚠️') ? 'text-amber-700' : 'text-slate-600'}`}>
                {ktpStatus}
              </p>
            )}
          </div>
        )}

        {/* KOLOM KAMERA SELFIE & LIVENESS */}
        <div className="bg-white rounded-xl border border-slate-200 p-3.5 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-slate-800">
              {mode === 'enroll' ? '2. Pemindaian Wajah Live (Liveness)' : 'Pemindaian Wajah Live'}
            </span>
            {livenessOk && (
              <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-100 text-emerald-800">
                ✓ Liveness Lolos
              </span>
            )}
          </div>

          {camError && (
            <div className="rounded-lg bg-rose-50 border border-rose-200 p-2.5 text-[11px] text-rose-800">
              {camError}
            </div>
          )}

          {camActive ? (
            <div className="space-y-2.5">
              <div className="relative overflow-hidden rounded-xl bg-slate-950 aspect-[4/3] flex items-center justify-center">
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  muted
                  className="w-full h-full object-cover scale-x-[-1]"
                />
                {/* Canvas Landmark Mesh Real-Time */}
                <canvas
                  ref={overlayRef}
                  className="pointer-events-none absolute inset-0 w-full h-full object-cover"
                />
                {/* Bingkai Oval e-KYC + Garis Scan */}
                <div
                  className={`pointer-events-none relative w-44 h-56 rounded-full border-4 overflow-hidden transition-colors flex items-center justify-center ${
                    faceDetected && qualityChecks.goodSize
                      ? 'border-emerald-400 shadow-[0_0_0_9999px_rgba(0,0,0,0.48)]'
                      : 'border-amber-400 shadow-[0_0_0_9999px_rgba(0,0,0,0.58)]'
                  }`}
                >
                  <div className="ekyc-scanline w-full h-0.5 bg-gradient-to-r from-transparent via-emerald-300 to-transparent shadow-[0_0_8px_#34d399]" />
                </div>

                {/* Indikator Kualitas Real-Time */}
                <div className="absolute top-2 left-2 right-2 flex flex-wrap gap-1 justify-center">
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-semibold ${qualityChecks.singleFace ? 'bg-emerald-600/90 text-white' : 'bg-slate-900/80 text-slate-300'}`}>
                    {qualityChecks.singleFace ? '✓ 1 Wajah' : '○ Cari Wajah'}
                  </span>
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-semibold ${qualityChecks.goodSize ? 'bg-emerald-600/90 text-white' : 'bg-slate-900/80 text-slate-300'}`}>
                    {qualityChecks.goodSize ? '✓ Jarak Pas' : '○ Jarak'}
                  </span>
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-semibold ${qualityChecks.goodLight ? 'bg-emerald-600/90 text-white' : 'bg-rose-600/90 text-white'}`}>
                    {qualityChecks.goodLight ? '✓ Cahaya Baik' : '✕ Gelap'}
                  </span>
                </div>

                <div className="absolute bottom-2 left-2 right-2 bg-slate-950/85 text-white text-[11px] text-center py-1.5 px-2.5 rounded-lg">
                  {statusHint}
                </div>
              </div>

              {/* Progress Bar Scan */}
              <div className="h-1.5 w-full rounded-full bg-slate-200 overflow-hidden">
                <div
                  className="h-full bg-emerald-500 transition-all duration-200"
                  style={{ width: `${scanProgress}%` }}
                />
              </div>

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => captureSelfie(livenessOk || blinkStateRef.current.frames >= 4)}
                  disabled={!faceDetected || !qualityChecks.singleFace || capturing}
                  className="flex-1 btn btn-p text-xs py-1.5 font-bold disabled:opacity-50"
                >
                  {capturing ? 'Memproses…' : '📸 Ambil Foto Manual'}
                </button>
                <button
                  type="button"
                  onClick={stopCamera}
                  className="btn btn-o text-xs py-1.5"
                >
                  Tutup Kamera
                </button>
              </div>
            </div>
          ) : selfieUrl ? (
            <div className="space-y-3 text-center">
              {/* Perbandingan Crop Wajah KTP vs Selfie (jika ada KTP) */}
              {mode === 'enroll' && ktpFaceCrop && selfieFaceCrop ? (
                <div className="rounded-xl bg-slate-50 border border-slate-200 p-3">
                  <div className="grid grid-cols-3 items-center gap-2">
                    <div>
                      <img src={ktpFaceCrop} alt="Wajah KTP" className="mx-auto w-16 h-16 rounded-lg object-cover border border-slate-300" />
                      <div className="text-[10px] text-slate-500 mt-1">Wajah KTP</div>
                    </div>
                    <div className="space-y-1">
                      <div className={`text-sm font-extrabold ${matchScore >= 60 ? 'text-emerald-700' : matchScore >= 45 ? 'text-amber-700' : 'text-rose-700'}`}>
                        {matchScore !== null ? `${matchScore}%` : '-'}
                      </div>
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                        {matchScore >= 60 ? 'Cocok' : matchScore >= 45 ? 'Sedang' : 'Tidak Cocok'}
                      </div>
                    </div>
                    <div>
                      <img src={selfieFaceCrop} alt="Wajah Selfie" className="mx-auto w-16 h-16 rounded-lg object-cover border border-emerald-400" />
                      <div className="text-[10px] text-slate-500 mt-1">Selfie Live</div>
                    </div>
                  </div>
                </div>
              ) : (
                <img
                  src={selfieUrl}
                  alt="Selfie Verifikasi"
                  className="mx-auto max-h-40 rounded-lg object-cover border border-emerald-300"
                />
              )}

              {mode === 'enroll' && matchScore !== null && matchScore < 55 && (
                <div className="rounded-lg bg-rose-50 border border-rose-200 p-2 text-[11px] text-rose-800 font-medium text-left">
                  ❌ Wajah pada selfie belum cocok dengan foto e-KTP Anda ({matchScore}%). Pastikan memakai KTP asli Anda di tempat terang.
                </div>
              )}

              <div className="flex flex-wrap items-center justify-center gap-2 text-[11px]">
                <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold">
                  ✓ Biometrik Terekam
                </span>
                {livenessOk && (
                  <span className="px-2 py-0.5 rounded bg-sky-100 text-sky-800 font-semibold">
                    ✓ Liveness Tervalidasi
                  </span>
                )}
              </div>

              <button
                type="button"
                onClick={startCamera}
                disabled={!modelsReady}
                className="btn btn-o text-xs py-1 px-3"
              >
                🔄 Pindai Ulang Wajah
              </button>
            </div>
          ) : (
            <div className="rounded-lg border-2 border-dashed border-slate-300 bg-slate-50 p-5 text-center space-y-2.5">
              <div className="text-3xl">🤳</div>
              <p className="text-xs text-slate-600">{statusHint}</p>
              <button
                type="button"
                onClick={startCamera}
                disabled={!modelsReady}
                className="btn btn-p text-xs py-2 px-4 font-bold disabled:opacity-50"
              >
                {modelsReady ? '📷 Buka Kamera Wajah' : 'Menyiapkan AI…'}
              </button>
            </div>
          )}
        </div>
      </div>

      {onCancel && (
        <div className="flex justify-end pt-1">
          <button type="button" onClick={() => { stopCamera(); onCancel(); }} className="btn btn-o text-xs py-1 px-3">
            Batal
          </button>
        </div>
      )}
    </div>
  );
}
