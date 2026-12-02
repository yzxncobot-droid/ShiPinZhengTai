/**
 * Probe a video or HLS stream after playback stalls or errors.
 * Never exposes internal server tokens or secrets in returned messages.
 *
 * Returns a user-facing Indonesian diagnostic message for HTTP/container/codec
 * failures, or null when transport/container headers look healthy.
 */
function looksLikeHlsUrl(url: string): boolean {
  try {
    const u = new URL(url, window.location.origin);
    return /\.m3u8$/i.test(u.pathname);
  } catch {
    return /\.m3u8(\?|$)/i.test(url);
  }
}

function checkCodecCompatibility(bytes: Uint8Array): string | null {
  if (!bytes || bytes.byteLength < 12) return null;
  let ascii = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    ascii += String.fromCharCode(bytes[i]);
  }
  const hasH264 = ascii.includes("avc1") || ascii.includes("avc3");
  const hasHevc = ascii.includes("hvc1") || ascii.includes("hev1");
  const hasAc3 = ascii.includes("ac-3") || ascii.includes("ec-3");

  if (hasHevc && !hasH264 && typeof document !== "undefined") {
    const v = document.createElement("video");
    const canHevc =
      v.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') !== "" ||
      v.canPlayType('video/mp4; codecs="hev1.1.6.L93.B0"') !== "";
    if (!canHevc) {
      return "Codec video HEVC (H.265) tidak didukung oleh browser ini. Gunakan video MP4 dengan codec H.264/AAC.";
    }
  }

  if (hasAc3 && !ascii.includes("mp4a") && typeof document !== "undefined") {
    const v = document.createElement("video");
    const canAc3 = v.canPlayType('audio/mp4; codecs="ac-3"') !== "" || v.canPlayType('audio/mp4; codecs="ec-3"') !== "";
    if (!canAc3) {
      return "Codec audio AC-3/Dolby tidak didukung oleh browser ini. Gunakan audio AAC (mp4a).";
    }
  }

  return null;
}

export async function probeStreamError(url: string): Promise<string | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  const hlsCandidate = looksLikeHlsUrl(url);

  try {
    const res = await fetch(url, {
      headers: hlsCandidate ? {} : { Range: "bytes=0-4095" },
      cache: "no-store",
      signal: controller.signal,
    });

    if (!res.ok) {
      const serverJson = await res.json().catch(() => null) as { errorCode?: string; error?: string } | null;
      const errorCodeMap: Record<string, string> = {
        MTPROTO_CONNECTION_FAILED: "Server tidak dapat terhubung ke layanan streaming Telegram (MTProto). Coba lagi sebentar.",
        MTPROTO_AUTH_FAILED: "Autentikasi layanan streaming Telegram bermasalah di server.",
        TELEGRAM_FILE_NOT_FOUND: "File video tidak ditemukan atau sudah dihapus dari Telegram.",
        TELEGRAM_FILE_REFERENCE_EXPIRED: "Referensi file Telegram kedaluwarsa. Tekan Coba Lagi untuk menyegarkan aliran video.",
        TELEGRAM_DC_MIGRATION: "Terjadi perpindahan server data Telegram. Tekan Coba Lagi.",
        TELEGRAM_FLOOD_WAIT: "Telegram membatasi permintaan sementara. Tunggu beberapa detik lalu coba lagi.",
        TELEGRAM_CHUNK_DOWNLOAD_FAILED: "Gagal mengunduh potongan video dari Telegram. Tekan Coba Lagi.",
        VIDEO_METADATA_INVALID: "Metadata atau format kontainer video tidak valid.",
        VIDEO_RANGE_INVALID: "Rentang byte permintaan video tidak valid.",
        VIDEO_CODEC_UNSUPPORTED: "Codec video tidak didukung oleh browser ini.",
      };
      if (serverJson?.errorCode && errorCodeMap[serverJson.errorCode]) {
        return errorCodeMap[serverJson.errorCode];
      }

      const messages: Record<number, string> = {
        401: "Sesi pemutaran tidak berlaku. Muat ulang halaman atau login kembali.",
        403: "Akun ini tidak memiliki akses untuk memutar video.",
        404: "File video tidak ditemukan atau sudah dihapus dari sumbernya.",
        413: "Ukuran file melebihi batas Bot API standar dan MTProto/Local Bot API sedang tidak tersedia.",
        416: "Server menolak rentang byte video. Muat ulang halaman untuk mencoba lagi.",
        429: "Terlalu banyak permintaan ke server Telegram. Tunggu beberapa detik lalu coba lagi.",
      };
      const message =
        messages[res.status] ??
        (res.status >= 500
          ? "Server streaming sedang mengalami gangguan sementara. Coba lagi sebentar."
          : "Server menolak permintaan pemutaran video.");
      return message;
    }

    const contentType = res.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase();
    const contentRange = res.headers.get("content-range");

    const isHlsMime =
      contentType === "application/vnd.apple.mpegurl" ||
      contentType === "application/x-mpegurl";

    if (hlsCandidate || isHlsMime) {
      const reader = res.body?.getReader();
      if (!reader) return "Playlist HLS kosong.";
      let sample: Uint8Array | undefined;
      try {
        sample = (await reader.read()).value;
      } finally {
        await reader.cancel().catch(() => {});
      }
      const text = sample ? new TextDecoder().decode(sample.subarray(0, 256)).trimStart() : "";
      if (text.startsWith("<") || text.startsWith("{") || text.startsWith("[")) {
        return "Server mengembalikan halaman error, bukan playlist HLS.";
      }
      if (!text.startsWith("#EXTM3U")) {
        return "Playlist HLS tidak valid (#EXTM3U tidak ditemukan).";
      }
      return null;
    }

    if (contentType && !contentType.startsWith("video/") && contentType !== "application/octet-stream") {
      await res.body?.cancel().catch(() => {});
      return "Server tidak mengembalikan format media video yang valid (" + contentType + ").";
    }
    if (res.status === 206 && contentRange && !/^bytes 0-\d+\/(\d+|\*)$/.test(contentRange)) {
      await res.body?.cancel().catch(() => {});
      return "Respons streaming memiliki header Content-Range yang tidak valid.";
    }
    if (res.status !== 200 && res.status !== 206) {
      await res.body?.cancel().catch(() => {});
      return "Server mengembalikan status HTTP tidak terduga (" + res.status + ").";
    }

    const reader = res.body?.getReader();
    if (!reader) return "Server tidak mengirim data video.";
    const headChunks: Uint8Array[] = [];
    let headLen = 0;
    try {
      while (headLen < 4096) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        headChunks.push(value);
        headLen += value.byteLength;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (headLen === 0) return "Server mengirim file video kosong.";

    const sample = new Uint8Array(headLen);
    let offset = 0;
    for (const c of headChunks) {
      sample.set(c, offset);
      offset += c.byteLength;
    }

    const ascii = new TextDecoder().decode(sample.subarray(0, Math.min(sample.byteLength, 256)));
    const trimmed = ascii.trimStart();
    if (trimmed.startsWith("<") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
      return "Server mengembalikan halaman HTML atau JSON error, bukan binary video.";
    }

    // Reject Matroska / AVI labeled or served improperly
    if (sample.byteLength >= 4 && sample[0] === 0x1a && sample[1] === 0x45 && sample[2] === 0xdf && sample[3] === 0xa3) {
      const ebmlHead = ascii.toLowerCase();
      if (!ebmlHead.includes("webm")) {
        return "Format video Matroska (MKV) tidak didukung langsung oleh browser. Gunakan MP4 (H.264/AAC).";
      }
    }
    if (sample.byteLength >= 12 && ascii.slice(0, 4) === "RIFF" && ascii.slice(8, 12) === "AVI ") {
      return "Format video AVI tidak didukung langsung oleh browser. Gunakan MP4 (H.264/AAC).";
    }

    // Verify MP4 ISO BMFF signature (`ftyp`) when claiming video/mp4
    if (contentType === "video/mp4" && sample.byteLength >= 8) {
      const boxType = new TextDecoder().decode(sample.subarray(4, 8));
      const validMp4RootBoxes = new Set(["ftyp", "moov", "mdat", "free", "skip", "wide"]);
      if (!validMp4RootBoxes.has(boxType)) {
        return "Data yang diterima bukan kontainer MP4 yang valid.";
      }
    }

    const headCodecErr = checkCodecCompatibility(sample);
    if (headCodecErr) return headCodecErr;

    // Verify tail-range seeking + check tail moov codecs when moov is at EOF
    const totalMatch = contentRange?.match(/^bytes 0-\d+\/(\d+)$/);
    const totalSize = totalMatch ? Number(totalMatch[1]) : 0;
    if (totalSize > 128) {
      const tailStart = Math.max(0, totalSize - 65536);
      const lastByte = totalSize - 1;
      const tailRes = await fetch(url, {
        headers: { Range: `bytes=${tailStart}-${lastByte}` },
        cache: "no-store",
        signal: controller.signal,
      });
      if (!tailRes.ok) {
        await tailRes.body?.cancel().catch(() => {});
        return tailRes.status >= 500
          ? "Server streaming gagal mengirim bagian akhir video. Coba lagi sebentar."
          : "Server menolak permintaan rentang akhir video (HTTP " + tailRes.status + ").";
      }
      const tailReader = tailRes.body?.getReader();
      if (tailReader) {
        const tailBufs: Uint8Array[] = [];
        let tailLen = 0;
        try {
          while (tailLen < 65536) {
            const { done, value } = await tailReader.read();
            if (done || !value) break;
            tailBufs.push(value);
            tailLen += value.byteLength;
          }
        } finally {
          await tailReader.cancel().catch(() => {});
        }
        if (tailLen > 0) {
          const tailAll = new Uint8Array(tailLen);
          let tOff = 0;
          for (const b of tailBufs) {
            tailAll.set(b, tOff);
            tOff += b.byteLength;
          }
          const tailCodecErr = checkCodecCompatibility(tailAll);
          if (tailCodecErr) return tailCodecErr;
        }
      }
    }

    return null;
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      return "Server streaming terlalu lama merespons. Periksa koneksi lalu coba lagi.";
    }
    if (err instanceof TypeError) {
      return "Gagal terhubung ke server streaming. Periksa koneksi lalu coba lagi.";
    }
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
