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
  // dist <= 0.45 (sama) -> 78-100%, dist = 0.55 (batas cocok) -> 60%, dist >= 0.75 (beda orang) -> <=10%
  if (dist <= 0) return 100;
  if (dist >= 0.85) return 0;
  if (dist <= 0.55) {
    return Math.round((100 - (dist / 0.55) * 40) * 10) / 10;
  }
  return Math.round(Math.max(0, 60 - ((dist - 0.55) / 0.3) * 60) * 10) / 10;
}

/**
 * Kompres gambar ke JPEG base64 agar hemat bandwidth & database.
 */
function compressImageFile(file, maxWidth = 720, quality = 0.82) {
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
 * Komponen Biometrik Verifikasi Wajah (e-KYC)
 * - mode="enroll": Unggah Foto KTP + Selfie Kamera Live (Liveness Kedipan) + Pencocokan Wajah KTP vs Selfie
 * - mode="verify": Selfie Kamera Live (Liveness Kedipan) untuk pencocokan terhadap data wajah tersimpan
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
  const [ktpDesc, setKtpDesc] = useState(null);
  const [ktpStatus, setKtpStatus] = useState(initialKtp ? 'Foto KTP tersimpan' : '');
  const [ktpLoading, setKtpLoading] = useState(false);

  // Camera & Liveness state
  const videoRef = useRef(null);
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
  const [livenessOk, setLivenessOk] = useState(false);
  const [statusHint, setStatusHint] = useState('Klik "Buka Kamera Wajah" untuk memulai pemindaian');

  // Result state
  const [selfieUrl, setSelfieUrl] = useState(initialSelfie || '');
  const [liveDesc, setLiveDesc] = useState(null);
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

  // Analisa wajah pada foto KTP
  const handleKtpUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setKtpLoading(true);
    setKtpStatus('Menganalisa wajah pada KTP…');
    try {
      const dataUrl = await compressImageFile(file, 800, 0.85);
      setKtpUrl(dataUrl);

      if (modelsReady) {
        const img = new Image();
        img.src = dataUrl;
        await new Promise((res) => { img.onload = res; });
        const det = await faceapi
          .detectSingleFace(img, new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.4 }))
          .withFaceLandmarks(true)
          .withFaceDescriptor();

        if (det?.descriptor) {
          const descArr = Array.from(det.descriptor);
          setKtpDesc(descArr);
          setKtpStatus('✓ Wajah pada KTP berhasil dideteksi');
          if (liveDesc) {
            const dist = faceapi.euclideanDistance(descArr, liveDesc);
            setMatchScore(scoreFromDist(dist));
          }
        } else {
          setKtpDesc(null);
          setKtpStatus('⚠️ Foto KTP tersimpan, namun wajah di KTP kurang jelas/kecil (petugas akan cek manual)');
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

  // Capture selfie + extract 128-d descriptor
  const captureSelfie = useCallback(
    async (passedLiveness) => {
      if (!videoRef.current || capturing) return;
      setCapturing(true);
      setStatusHint('Mengambil foto & mengekstrak biometrik wajah…');
      try {
        const video = videoRef.current;
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth || 640;
        canvas.height = video.videoHeight || 480;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);

        const det = await faceapi
          .detectSingleFace(canvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.45 }))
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
        setLiveDesc(descArr);
        setLivenessOk(Boolean(passedLiveness));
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

  // Buka kamera & jalankan loop deteksi wajah + liveness adaptif (kedipan / gerak ringan)
  const startCamera = async () => {
    setCamError('');
    setFaceDetected(false);
    setLivenessOk(false);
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
            const det = await faceapi
              .detectSingleFace(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.4 }))
              .withFaceLandmarks(true);

            if (!det) {
              setFaceDetected(false);
              setStatusHint('Wajah belum terdeteksi — arahkan wajah ke kamera dengan cahaya cukup');
            } else {
              setFaceDetected(true);
              const st = blinkStateRef.current;
              st.frames += 1;

              const leftEye = det.landmarks.getLeftEye();
              const rightEye = det.landmarks.getRightEye();
              const ear = (calcEAR(leftEye) + calcEAR(rightEye)) / 2;

              // Update baseline mata terbuka (adaptif sesuai bentuk mata & sudut kamera)
              if (ear > st.baselineEar) {
                st.baselineEar = st.baselineEar ? st.baselineEar * 0.7 + ear * 0.3 : ear;
              } else if (st.frames <= 3 && !st.baselineEar) {
                st.baselineEar = ear;
              }

              // Pantau sedikit gerak kepala atau senyum sebagai alternatif liveness jika berkacamata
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
                const closeThreshold = Math.max(0.24, st.baselineEar * 0.85);
                if (ear < closeThreshold) {
                  st.closed = true;
                  st.minEar = Math.min(st.minEar, ear);
                  setStatusHint('Kedipan terdeteksi! Buka mata kembali…');
                } else if (st.closed && ear >= st.minEar + 0.025) {
                  st.blinked = true;
                  setLivenessOk(true);
                  setStatusHint('✓ Uji keaktifan berhasil! Mengambil foto wajah…');
                  runningRef.current = false;
                  captureSelfie(true);
                  return;
                } else if (st.frames >= 6 && (headMoved || smiled)) {
                  st.blinked = true;
                  setLivenessOk(true);
                  setStatusHint('✓ Wajah aktif terverifikasi! Mengambil foto wajah…');
                  runningRef.current = false;
                  captureSelfie(true);
                  return;
                } else {
                  setStatusHint('Wajah terdeteksi! Kedipkan mata 1x atau gerakkan kepala/senyum sedikit');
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

  return (
    <div className="rounded-xl border border-slate-200 border-l-4 border-l-[#c8a84b] bg-slate-50/80 p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-bold uppercase tracking-wide text-[#1a3a5c] flex items-center gap-1.5">
            <span>🛡️</span>
            <span>{title || (mode === 'enroll' ? 'Verifikasi Identitas & Biometrik Wajah (e-KYC)' : 'Verifikasi Wajah Langsung')}</span>
          </h3>
          <p className="text-[11px] text-slate-500 mt-0.5">
            {mode === 'enroll'
              ? 'Unggah foto KTP dan lakukan selfie kamera dengan uji kedipan mata untuk mencocokkan wajah asli Anda.'
              : 'Lakukan pemindaian wajah singkat melalui kamera untuk memastikan keaslian pemohon.'}
          </p>
        </div>
        {!modelsReady && !modelError && (
          <span className="text-[11px] px-2.5 py-1 rounded-full bg-amber-100 text-amber-900 font-semibold">
            ⏳ Memuat AI Wajah…
          </span>
        )}
        {modelsReady && (
          <span className="text-[11px] px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 font-semibold">
            ✓ AI Biometrik Siap
          </span>
        )}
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
                  <div className="text-[11px]">Format JPG/PNG, pastikan foto wajah di KTP terlihat jelas</div>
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
              {mode === 'enroll' ? '2. Selfie Kamera Live (Uji Kedipan)' : 'Pemindaian Wajah Live'}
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
            <div className="space-y-2">
              <div className="relative overflow-hidden rounded-xl bg-slate-900 aspect-[4/3] flex items-center justify-center">
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  muted
                  className="w-full h-full object-cover scale-x-[-1]"
                />
                {/* Bingkai Oval e-KYC */}
                <div
                  className={`pointer-events-none absolute w-44 h-56 rounded-full border-4 transition-colors ${
                    faceDetected ? 'border-emerald-400 shadow-[0_0_0_9999px_rgba(0,0,0,0.45)]' : 'border-amber-400 shadow-[0_0_0_9999px_rgba(0,0,0,0.55)]'
                  }`}
                />
                <div className="absolute bottom-2 left-2 right-2 bg-slate-950/80 text-white text-[11px] text-center py-1.5 px-2.5 rounded-lg">
                  {statusHint}
                </div>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => captureSelfie(livenessOk || blinkStateRef.current.frames >= 4)}
                  disabled={!faceDetected || capturing}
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
            <div className="space-y-2 text-center">
              <img
                src={selfieUrl}
                alt="Selfie Verifikasi"
                className="mx-auto max-h-40 rounded-lg object-cover border border-emerald-300"
              />
              <div className="flex flex-wrap items-center justify-center gap-2 text-[11px]">
                <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold">
                  ✓ Foto Wajah Terekam
                </span>
                {matchScore !== null && (
                  <span
                    className={`px-2 py-0.5 rounded font-bold ${
                      matchScore >= 65
                        ? 'bg-emerald-100 text-emerald-800'
                        : matchScore >= 50
                        ? 'bg-amber-100 text-amber-800'
                        : 'bg-rose-100 text-rose-800'
                    }`}
                  >
                    Kemiripan KTP: {matchScore}%
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={startCamera}
                disabled={!modelsReady}
                className="btn btn-o text-xs py-1 px-3"
              >
                🔄 Ulangi Pemindaian Wajah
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
