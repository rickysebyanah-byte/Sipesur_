import { useEffect, useState } from 'react';
import api from '../api';

const ROM = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];

let cachedDesa = null;

/**
 * Pratinjau langsung (Live Preview) Surat Dinas / Surat Keluar resmi
 * dengan tata letak KOP & tanda tangan yang menyerupai hasil cetak PDF A4.
 */
export default function LiveSuratDinasPreview({
  nomor,
  tujuan,
  perihal,
  isi,
  tanggal,
  activeField = null,
  lurahNama,
  lurahNip,
  lurahJabatan,
}) {
  const [desa, setDesa] = useState(cachedDesa);

  useEffect(() => {
    if (cachedDesa) return;
    api.get('/profil-desa')
      .then((r) => {
        if (r.data) {
          cachedDesa = r.data;
          setDesa(r.data);
        }
      })
      .catch(() => {});
  }, []);

  const now = new Date();
  const pemkab = (desa?.kabupaten_kota || 'Pemerintah Kota Medan').toUpperCase();
  const namaDesa = (desa?.nama_desa || 'Kelurahan Suka Maju').toUpperCase();
  const namaDesaTitle = desa?.nama_desa || 'Kelurahan Suka Maju';
  const kecamatan = (desa?.kecamatan || 'Kecamatan Medan Johor').toUpperCase();
  const alamatLengkap = [
    desa?.alamat || 'Jl. STM No. 40, Kelurahan Suka Maju',
    desa?.kode_pos ? `Kode Pos ${desa.kode_pos}` : 'Kode Pos 20146',
    desa?.telepon ? `Telp. ${desa.telepon}` : '',
  ]
    .filter(Boolean)
    .join(' • ');

  const namaLokasi = namaDesaTitle.replace(/^(kelurahan|desa)\s+/i, '') || 'Suka Maju';
  const tanggalStr =
    tanggal || now.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
  const nomorTampil =
    nomor || `005/XXX/KEL-SKM/${ROM[now.getMonth()]}/${now.getFullYear()}`;

  const namaLurah = lurahNama || desa?.nama_lurah || 'Muhammad Iqbal Samosir, S.E., M.A.P.';
  const nipLurah = lurahNip || desa?.nip_lurah || '198506122010011005';
  const jabatanLurah = lurahJabatan || desa?.jabatan_lurah || 'Lurah';

  const hl = (field) =>
    activeField === field
      ? 'bg-amber-100/90 ring-2 ring-amber-400 rounded px-1 -mx-1 transition-all'
      : 'transition-all';

  return (
    <div className="bg-white border border-slate-300 shadow-md rounded-lg p-5 sm:p-6 text-slate-900 font-serif text-[11px] leading-relaxed select-text">
      {/* KOP SURAT RESMI */}
      <div className="relative flex items-center justify-center pb-2.5 border-b-2 border-slate-900">
        {desa?.logo_url && (
          <img
            src={desa.logo_url}
            alt="Logo Kelurahan"
            className="w-11 h-11 object-contain absolute left-0 top-0"
          />
        )}
        <div className={`text-center ${desa?.logo_url ? 'px-12' : ''}`}>
          <div className="font-sans font-bold text-[11px] tracking-wide">{pemkab}</div>
          <div className="font-sans font-extrabold text-[13px] tracking-wide">{namaDesa}</div>
          <div className="font-sans font-bold text-[10px] tracking-wide">{kecamatan}</div>
          <div className="font-sans text-[8.5px] text-slate-600 mt-0.5">{alamatLengkap}</div>
        </div>
      </div>
      <div className="border-b border-slate-900 mt-[2px] mb-3.5" />

      {/* NOMOR, PERIHAL & TUJUAN */}
      <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 mb-4 font-sans text-[10.5px]">
        <div className="sm:col-span-7 space-y-0.5">
          <div className="flex gap-1.5">
            <span className="w-16 shrink-0">Nomor</span>
            <span>:</span>
            <span className="font-semibold tabular-nums">{nomorTampil}</span>
          </div>
          <div className="flex gap-1.5">
            <span className="w-16 shrink-0">Sifat</span>
            <span>:</span>
            <span>Penting</span>
          </div>
          <div className="flex gap-1.5">
            <span className="w-16 shrink-0">Lampiran</span>
            <span>:</span>
            <span>-</span>
          </div>
          <div className="flex gap-1.5 items-start">
            <span className="w-16 shrink-0">Perihal</span>
            <span>:</span>
            <span className={`font-semibold ${hl('perihal')}`}>
              {perihal?.trim() ? (
                perihal
              ) : (
                <span className="text-amber-700 bg-amber-50 px-1 rounded italic font-normal">
                  [Perihal surat dinas akan tampil di sini]
                </span>
              )}
            </span>
          </div>
        </div>

        <div className="sm:col-span-5 text-left space-y-0.5 sm:pl-2">
          <div className="sm:text-right mb-1.5">
            {namaLokasi}, {tanggalStr}
          </div>
          <div>Kepada Yth.</div>
          <div className={`font-bold ${hl('tujuan')}`}>
            {tujuan?.trim() ? (
              tujuan
            ) : (
              <span className="text-amber-700 bg-amber-50 px-1 rounded italic font-normal">
                [Nama tujuan / penerima]
              </span>
            )}
          </div>
          <div>di -</div>
          <div className="pl-3">Tempat</div>
        </div>
      </div>

      {/* ISI SURAT */}
      <div className="space-y-2.5 text-[11px] font-sans">
        <p>Dengan hormat,</p>

        <div className={`whitespace-pre-wrap text-justify min-h-[72px] ${hl('isi_surat')}`}>
          {isi?.trim() ? (
            isi
          ) : (
            <span className="text-amber-700 bg-amber-50 px-1.5 py-0.5 rounded italic">
              [Isi redaksi surat dinas yang Anda ketik di sebelah kiri akan muncul otomatis di bagian ini…]
            </span>
          )}
        </div>

        <p className="text-justify">
          Demikian surat ini kami sampaikan untuk menjadi perhatian dan tindak lanjut sebagaimana mestinya. Atas perhatian dan kerja samanya kami ucapkan terima kasih.
        </p>
      </div>

      {/* TANDA TANGAN LURAH */}
      <div className="mt-6 flex justify-end font-sans text-[10.5px]">
        <div className="w-52 text-center">
          <div>
            {jabatanLurah} {namaDesaTitle},
          </div>
          <div className="my-2 h-11 flex items-center justify-center">
            <span className="text-[9px] text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded">
              ✓ TTE Resmi Lurah (Otomatis di PDF)
            </span>
          </div>
          <div className="font-bold underline">{namaLurah}</div>
          <div className="text-[9.5px] text-slate-600">NIP. {nipLurah}</div>
        </div>
      </div>

      {/* FOOTER */}
      <div className="mt-5 pt-2 border-t border-slate-200 text-center font-sans text-[8.5px] text-slate-400">
        {namaDesaTitle} • {alamatLengkap}
      </div>
    </div>
  );
}
