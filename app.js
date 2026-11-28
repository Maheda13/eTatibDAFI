/* ==========================================================================
   Asisten Tata Tertib Sekolah — Core Application Logic (v2)
   ========================================================================== */
(function (root) {
  "use strict";

  const DATA_URL = "./data/tata-tertib.json";
  const CACHE_STORAGE_KEY = "tatib_dafi_dataset_v1";
  const MAX_INITIAL_RESULTS = 5;
  const SCORE_CUTOFF = 0.42;

  const FUSE_OPTIONS = {
    includeScore: true,
    ignoreLocation: true,
    threshold: 0.30,
    minMatchCharLength: 2,
    useExtendedSearch: false,
    keys: [
      { name: "kata_kunci", weight: 0.40 },
      { name: "judul", weight: 0.25 },
      { name: "kategori", weight: 0.12 },
      { name: "pasal", weight: 0.08 },
      { name: "isi", weight: 0.15 }
    ]
  };

  const STOPWORDS = new Set([
    "apa", "apakah", "aturan", "aturannya", "peraturan", "tentang", "mengenai", "soal",
    "pasal", "ayat", "jika", "kalau", "kalo", "bila", "apabila", "misal", "misalnya",
    "bagaimana", "gimana", "berapa", "siapa", "kapan", "dimana", "pas", "saat", "waktu",
    "ketika", "di", "ke", "dari", "yang", "yg", "dan", "atau", "untuk", "buat", "bagi",
    "pada", "dalam", "dengan", "oleh", "ini", "itu", "ada", "boleh", "dapat", "bisa",
    "tidak", "tak", "ga", "gak", "enggak", "nggak", "bukan", "harus", "wajib", "kena",
    "sanksi", "sanksinya", "konsekuensi", "konsekuensinya", "hukuman", "hukumannya",
    "poin", "poinnya", "siswa", "siswi", "santri", "murid", "anak", "sekolah", "guru",
    "tolong", "cari", "carikan", "lihat", "info", "dong", "ya", "sih", "nih", "kok",
    "bolehkah", "bagaimanakah", "bawa", "membawa", "pakai", "memakai", "datang",
    "masuk", "kenapa", "mengapa", "lebih", "kurang", "kali",
    "ketentuan", "baik", "benar", "tepat", "jelaskan", "sebutkan"
  ]);

  const VALID_TIPE = new Set(["pelanggaran", "kewajiban", "hak", "prosedur"]);
  const wordRegexCache = new Map();

  // --------------------------------------------------------------------------
  // Pure Search & Formatting Helpers
  // --------------------------------------------------------------------------

  function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function getWordRegex(token) {
    let re = wordRegexCache.get(token);
    if (!re) {
      re = new RegExp(
        `(^|[^\\p{L}\\p{N}])${escapeRegExp(token)}([^\\p{L}\\p{N}]|$)`,
        "iu"
      );
      wordRegexCache.set(token, re);
    }
    return re;
  }

  function stripGreetingPrefix(raw) {
    return String(raw || "")
      .trim()
      .replace(
        /^(?:ass?alam(?:u['’`]?alaikum)?(?:\s+warahmatullahi\s+wabarakatuh)?|salam|halo|hai|hi|hello|permisi|selamat\s+(?:pagi|siang|sore|malam))[\s,!.?-]*/i,
        ""
      )
      .trim();
  }

  function preprocessQuery(raw) {
    const withoutGreeting = stripGreetingPrefix(raw) || String(raw || "");
    const normalized = withoutGreeting
      .toLowerCase()
      .replace(/\bsp\s+([1-3])\b/g, "sp$1")
      .replace(/[^\p{L}\p{N}\s-]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (!normalized) {
      return { cleaned: "", tokens: [] };
    }

    const words = normalized.split(" ");
    let filtered = words.length > 1 ? words.filter((w) => !STOPWORDS.has(w)) : words;
    if (filtered.length === 0) {
      filtered = words;
    }

    // Drop stray single-character tokens (e.g. "1", "a") when paired with real words
    const meaningful = filtered.filter((w) => w.length >= 2);
    const finalWords = meaningful.length > 0 ? meaningful : filtered;
    const uniqueTokens = Array.from(new Set(finalWords));

    return {
      cleaned: uniqueTokens.join(" "),
      tokens: uniqueTokens
    };
  }

  function extractCategories(rules) {
    const counts = new Map();
    for (const rule of rules) {
      const cat = typeof rule.kategori === "string" ? rule.kategori.trim() : "";
      if (!cat) continue;
      counts.set(cat, (counts.get(cat) || 0) + 1);
    }
    return Array.from(counts.entries()).map(([name, count]) => ({ name, count }));
  }

  function matchCategoryCommand(rawQuery, categories) {
    const trimmed = String(rawQuery || "").trim();
    if (!trimmed || !categories.length) return null;

    const lower = trimmed.toLowerCase();
    const prefixMatch = lower.match(/^(?:lihat semua|kategori|pencarian cepat)\s*:?\s*(.+)$/i);
    const candidateText = prefixMatch ? prefixMatch[1].trim() : lower;

    for (const cat of categories) {
      if (cat.name.toLowerCase() === candidateText) {
        return cat.name;
      }
    }

    if (prefixMatch && candidateText.length >= 3) {
      const partial = categories.find((cat) =>
        cat.name.toLowerCase().includes(candidateText)
      );
      if (partial) return partial.name;
    }

    return null;
  }

  function exactMatchScore(rule, token) {
    if (rule.id.toLowerCase() === token) return 0;
    const re = getWordRegex(token);
    if (Array.isArray(rule.kata_kunci) && rule.kata_kunci.some((k) => re.test(String(k)))) {
      return 0.01;
    }
    if (re.test(rule.judul)) return 0.04;
    if (re.test(rule.isi) || re.test(rule.sanksi || "")) return 0.14;
    if (re.test(rule.kategori) || re.test(rule.pasal)) return 0.18;
    return -1;
  }

  function matchToken(fuse, rules, token) {
    const exactId = rules.find((r) => r.id.toLowerCase() === token);
    if (exactId) {
      return [{ item: exactId, score: 0 }];
    }

    // Short acronyms (<= 3 chars: "hp", "bk", "uks", "sp", "sp1", "spt")
    // require whole-word matching to avoid false fuzzy matches inside long words
    if (token.length <= 3) {
      const hits = [];
      for (const r of rules) {
        const score = exactMatchScore(r, token);
        if (score >= 0) {
          hits.push({ item: r, score });
        }
      }
      return hits;
    }

    const hits = new Map();
    for (const r of fuse.search(token)) {
      if (typeof r.score === "number" && r.score <= SCORE_CUTOFF) {
        hits.set(r.item.id, { item: r.item, score: r.score });
      }
    }

    // Ensure exact word matches in title/keywords/isi/sanksi are accurately prioritized
    for (const r of rules) {
      const exactScore = exactMatchScore(r, token);
      if (exactScore < 0) continue;
      const prev = hits.get(r.id);
      if (!prev || prev.score > exactScore) {
        hits.set(r.id, { item: r, score: exactScore });
      }
    }

    return Array.from(hits.values());
  }

  function searchRules(fuse, rawQuery, rulesList) {
    if (!fuse) return [];
    const rules = Array.isArray(rulesList) ? rulesList : fuse._docs || [];
    const { cleaned, tokens } = preprocessQuery(rawQuery);
    if (!cleaned || tokens.length === 0) return [];

    // Direct ID lookup (e.g. "DAFI-ELK-05")
    const exactIdRule = rules.find((r) => r.id.toLowerCase() === cleaned);
    if (exactIdRule) {
      return [exactIdRule];
    }

    const candidateMap = new Map();

    if (tokens.length === 1) {
      for (const hit of matchToken(fuse, rules, tokens[0])) {
        candidateMap.set(hit.item.id, {
          item: hit.item,
          bestScore: hit.score,
          matchedTokens: 1
        });
      }
    } else {
      const minRequired =
        tokens.length <= 2 ? tokens.length : Math.ceil(tokens.length * 0.6);

      const tokenHits = new Map();
      for (const token of tokens) {
        for (const hit of matchToken(fuse, rules, token)) {
          const entry = tokenHits.get(hit.item.id) || { item: hit.item, scores: [] };
          entry.scores.push(hit.score);
          tokenHits.set(hit.item.id, entry);
        }
      }

      for (const [id, entry] of tokenHits.entries()) {
        if (entry.scores.length < minRequired) continue;
        const avgScore =
          entry.scores.reduce((sum, s) => sum + s, 0) / entry.scores.length;
        const coverage = entry.scores.length / tokens.length;
        candidateMap.set(id, {
          item: entry.item,
          bestScore: avgScore * (1.1 - 0.3 * coverage),
          matchedTokens: entry.scores.length
        });
      }

      // Tight full-phrase boost (e.g. multi-word kata_kunci like "uang saku")
      for (const r of fuse.search(cleaned)) {
        if (typeof r.score === "number" && r.score <= 0.25) {
          const prev = candidateMap.get(r.item.id);
          if (!prev || r.score < prev.bestScore) {
            candidateMap.set(r.item.id, {
              item: r.item,
              bestScore: r.score,
              matchedTokens: tokens.length
            });
          }
        }
      }
    }

    const sorted = Array.from(candidateMap.values()).sort((a, b) => {
      if (b.matchedTokens !== a.matchedTokens) {
        return b.matchedTokens - a.matchedTokens;
      }
      return a.bestScore - b.bestScore;
    });

    // Adaptive cutoff: prioritize full-token matches and trim partial/weak noise
    if (sorted.length > 0) {
      const topTokens = sorted[0].matchedTokens;
      if (tokens.length >= 2 && topTokens === tokens.length && sorted[0].bestScore <= 0.22) {
        return sorted
          .filter((e) => e.matchedTokens === topTokens && e.bestScore <= 0.28)
          .map((e) => e.item);
      }
      if (sorted[0].bestScore <= 0.08) {
        return sorted
          .filter((e) => e.matchedTokens === topTokens && e.bestScore <= 0.16)
          .map((e) => e.item);
      }
    }

    return sorted.map((entry) => entry.item);
  }

  function formatDisplayDocName(dokumen) {
    return String(dokumen || "")
      .replace(/DAFI\s+Pesantren\s+Al-?Qur['’`]?an\s+Science/gi, "DAFI")
      .replace(/\s+/g, " ")
      .trim();
  }

  function formatDisplayPage(halaman) {
    return String(halaman || "")
      .replace(/\s*\(PDF\s+hal\.[^)]*\)/gi, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function resolveSourceInfo(rule, metadata) {
    const sumber = rule && rule.sumber && typeof rule.sumber === "object" ? rule.sumber : {};
    const rawDokumen =
      (typeof sumber.dokumen === "string" && sumber.dokumen.trim()) ||
      (metadata && typeof metadata.sumber_dokumen === "string" && metadata.sumber_dokumen.trim()) ||
      (metadata && metadata.judul_dokumen
        ? `${metadata.judul_dokumen}${metadata.nama_sekolah ? ` — ${metadata.nama_sekolah}` : ""}`
        : "");
    const rawHalaman =
      typeof sumber.halaman === "string" && sumber.halaman.trim()
        ? sumber.halaman.trim()
        : "";
    return {
      dokumen: formatDisplayDocName(rawDokumen),
      halaman: formatDisplayPage(rawHalaman),
      rawHalaman
    };
  }

  function detectQueryIntent(rawQuery) {
    const raw = String(rawQuery || "").trim();
    if (!raw) return "umum";

    const q = stripGreetingPrefix(raw).toLowerCase();
    if (!q) {
      return "sapaan";
    }
    if (/^(?:terima\s*kasih|makasih|syukron|jazakall?ah|thanks)(?:\s+(?:banyak|infonya|ya|min))?[\s!.]*$/i.test(q)) {
      return "terima_kasih";
    }
    if (
      /(?:apa\s+(?:saja\s+)?yang\s+bisa\s+(?:saya\s+|aku\s+|kami\s+|di)?tanya(?:kan)?|bisa\s+tanya\s+apa(?:\s+saja)?|tanya\s+apa\s+saja)/i.test(q) ||
      /^(?:bantuan|help|panduan|pedoman(?:\s+penggunaan)?|cara\s+pakai|cara\s+penggunaan|garis\s+besar(?:\s+tatib|\s+tata\s+tertib)?|menu|fitur)[\s?!.]*$/i.test(q) ||
      /(?:garis\s+besar|ringkasan|daftar\s+isi|cakupan)\s+(?:tatib|tata\s+tertib|aturan)/i.test(q) ||
      /(?:bagaimana|gimana)\s+cara\s+(?:pakai|menggunakan|mencari\s+di)\s+(?:aplikasi|etatib|ini)/i.test(q) ||
      /^(?:apa\s+isi|isinya\s+apa\s+saja)(?:\s+(?:tatib|tata\s+tertib|aplikasi\s+ini))?[\s?!.]*$/i.test(q)
    ) {
      return "panduan";
    }
    if (/\b(?:sanksi|sanksinya|hukum|hukuman|hukumannya|konsekuensi|konsekuensinya|denda|poin|akibat|kena apa|melanggar|pelanggaran|sp|sp1|sp2|sp3|spt|skorsing)\b/i.test(q)) {
      return "sanksi";
    }
    if (/\b(?:boleh|bolehkah|diperbolehkan|diizinkan|dilarang|larangan|apakah boleh|diijinkan)\b/i.test(q)) {
      return "izin";
    }
    if (/\b(?:kapan|jam|pukul|jadwal|berapa lama|durasi|batas waktu|hari apa)\b/i.test(q)) {
      return "waktu";
    }
    if (/\b(?:bagaimana|gimana|cara|caranya|prosedur|syarat|syaratnya|alur|tahapan|mekanisme|mengajukan)\b/i.test(q)) {
      return "prosedur";
    }
    if (/\b(?:apa itu|apa yang dimaksud|pengertian|definisi|artinya|maksudnya)\b/i.test(q)) {
      return "definisi";
    }
    return "umum";
  }

  function cleanRuleTopic(judul) {
    return String(judul || "")
      .replace(/^(?:pelanggaran(?:\s+berat(?:\s+tanpa\s+restitusi)?|\s+ringan)?|ketentuan(?:\s+umum)?|aturan)\s*:\s*/i, "")
      .trim();
  }

  function formatDisplayPasal(pasal) {
    return String(pasal || "")
      .replace(/\bKategori Pelanggaran\b/gi, "Pelanggaran")
      .replace(/\bTata Tertib\s+/gi, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function summarizeCrisp(text, maxLen) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean || clean.length <= maxLen) return clean;
    const slice = clean.slice(0, maxLen);
    const sentenceEnd = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("; "));
    if (sentenceEnd >= Math.floor(maxLen * 0.55)) {
      return slice.slice(0, sentenceEnd + 1).trim();
    }
    const wordEnd = slice.lastIndexOf(" ");
    return `${(wordEnd > 40 ? slice.slice(0, wordEnd) : slice).trim()}…`;
  }

  function buildGuideReply(categories, metadata, rulesCount) {
    const topicNames = Array.isArray(categories)
      ? categories.map((c) => `${c.name} (${c.count})`)
      : [];
    const sekolah = (metadata && metadata.nama_sekolah) || "DAFI Pesantren Al-Qur'an Science";
    const versi = (metadata && metadata.versi) || "TA 2025/2026";
    const sumberDok = formatDisplayDocName(
      (metadata && metadata.sumber_dokumen) || `Tata Tertib Santri ${sekolah} (${versi})`
    );

    return {
      leadText: `Panduan & Garis Besar Tata Tertib (${rulesCount || 0} Pasal Resmi)`,
      introText: `Anda dapat menanyakan aturan, larangan, jadwal, prosedur perizinan, hingga konsekuensi pelanggaran di ${sekolah} (${versi}).`,
      sections: [
        {
          title: "Garis Besar Isi Tata Tertib",
          items: [
            topicNames.length > 0
              ? `Mencakup ${topicNames.length} topik utama: ${topicNames.join(", ")}.`
              : "Mencakup Tata Tertib Umum, Tata Tertib Sekolah, Kepengasuhan, serta Penghargaan & Konsekuensi.",
            "Tingkatan pelanggaran terbagi menjadi Ringan, Sedang, dan Berat (dengan/tanpa restitusi hingga SP1–SPT)."
          ]
        },
        {
          title: "Pedoman Penggunaan Cepat",
          items: [
            "Tulis pertanyaan langsung atau 1–3 kata kunci (contoh: \"bolehkah bawa hp\", \"sanksi telat sholat\", \"jadwal penjengukan\", \"visi misi\").",
            "Tekan tombol \"Pencarian Cepat\" di bawah untuk menelusuri seluruh topik, atau klik chip kata kunci cepat.",
            "Gunakan \"Salin Pasal\" untuk menyalin rujukan ke WhatsApp, dan tombol \"PDF\" / \"2024\" di atas untuk membuka dokumen asli."
          ]
        }
      ],
      examples: ["bolehkah bawa hp", "sanksi telat sholat", "jadwal penjengukan", "aturan seragam"],
      sourceText: `Sumber: ${sumberDok} • Tersinkron dengan berkas PDF resmi.`
    };
  }

  function formatShortPasal(pasal) {
    const str = String(pasal || "").trim();
    if (!str) return "Tata Tertib Santri";
    const firstPart = str.split("&")[0].trim();
    const parts = firstPart.split("•").map((p) => p.trim()).filter(Boolean);
    return parts.length > 1 ? parts[1] : parts[0];
  }

  function appendInlineFormattedText(parentEl, text) {
    const str = String(text || "");
    const parts = str.split(/(\*[^*]+\*)/g);
    const frag = document.createDocumentFragment();
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
        const strong = document.createElement("strong");
        strong.className = "inline-pasal-ref";
        strong.textContent = part.slice(1, -1);
        frag.appendChild(strong);
      } else {
        frag.appendChild(document.createTextNode(part));
      }
    }
    parentEl.appendChild(frag);
  }

  function extractPdfPageNumber(halaman) {
    const m = String(halaman || "").match(/PDF\s+hal\.\s*(\d+)/i);
    return m ? Number(m[1]) : null;
  }

  function buildConversationalReply(rawQuery, results, metadata, options) {
    if (!Array.isArray(results) || results.length === 0) return null;

    const opts = options || {};
    const top = results[0];
    const { dokumen, halaman } = resolveSourceInfo(top, metadata);
    const sourceBase = [dokumen, halaman].filter(Boolean).join(" • ");

    if (opts.categoryName) {
      const previewTitles = results.slice(0, 3).map((r) => cleanRuleTopic(r.judul));
      const suffix = results.length > 3 ? `, dan ${results.length - 3} ketentuan lainnya` : "";
      return {
        leadText: `Pencarian Cepat "${opts.categoryName}" (${results.length} pasal):`,
        answerText: `Membahas ${previewTitles.join("; ")}${suffix}. Rincian bunyi pasal resmi tersedia di bawah.`,
        noteText: "",
        sourceText: dokumen
          ? `Sumber: ${dokumen} (pasal & halaman tercantum di tiap kartu).`
          : ""
      };
    }

    const intent = detectQueryIntent(rawQuery);
    const topic = cleanRuleTopic(top.judul);
    const shortPasal = formatShortPasal(top.pasal);
    const hasCustomSummary = typeof top.ringkasan === "string" && top.ringkasan.trim().length > 0;
    const hasSanksi = typeof top.sanksi === "string" && top.sanksi.trim().length > 0;
    const hasTingkat = typeof top.tingkat === "string" && top.tingkat.trim().length > 0;

    let leadText = "";
    let answerText = "";

    if (hasCustomSummary) {
      answerText = top.ringkasan.trim();
      if (intent === "sanksi" && hasSanksi) {
        const tingkatLabel = hasTingkat ? `Tingkat ${top.tingkat.trim()}: ` : "Konsekuensi: ";
        leadText = `Konsekuensi terkait ${topic}:`;
        answerText = `${tingkatLabel}${top.sanksi.trim()} ${answerText}`;
      }
    } else {
      if (intent === "sanksi") {
        leadText = hasSanksi
          ? `Konsekuensi terkait ${topic}:`
          : `Ketentuan resmi terkait ${topic}:`;
      } else if (intent === "izin") {
        leadText =
          top.tipe === "hak"
            ? `Hak santri terkait ${topic}:`
            : top.tipe === "pelanggaran"
              ? `Ketentuan larangan — ${topic}:`
              : `Aturan izin mengenai ${topic}:`;
      } else if (intent === "waktu") {
        leadText = `Waktu/jadwal terkait ${topic}:`;
      } else if (intent === "prosedur") {
        leadText = `Prosedur resmi ${topic}:`;
      } else if (intent === "definisi") {
        leadText = `Pengertian & ketentuan ${topic}:`;
      }

      const parts = [];
      const crispBody = summarizeCrisp(top.isi, 220);
      if (intent === "sanksi" && hasSanksi) {
        const tingkatLabel = hasTingkat ? `Tingkat ${top.tingkat.trim()} — ` : "";
        parts.push(`${tingkatLabel}${top.sanksi.trim()}`);
        parts.push(`Menurut ketentuan pada *${shortPasal}*, ${crispBody.charAt(0).toLowerCase()}${crispBody.slice(1)}`);
      } else {
        parts.push(`Menurut ketentuan pada *${shortPasal}*, ${crispBody.charAt(0).toLowerCase()}${crispBody.slice(1)}`);
        if (hasSanksi) {
          const tingkatInfo = hasTingkat ? ` (${top.tingkat.trim()})` : "";
          parts.push(`Konsekuensi${tingkatInfo}: ${summarizeCrisp(top.sanksi, 160)}`);
        } else if (hasTingkat) {
          parts.push(`Kategori tingkat: ${top.tingkat.trim()}.`);
        }
      }
      answerText = parts.join(" ");
    }

    let noteText = "";
    if (results.length > 1) {
      const relatedTitles = results
        .slice(1, 3)
        .map((r) => cleanRuleTopic(r.judul))
        .join("; ");
      const moreCount = results.length > 3 ? ` (+${results.length - 3} lainnya)` : "";
      noteText = `Terkait lainnya: ${relatedTitles}${moreCount}.`;
    }

    return {
      leadText,
      answerText,
      noteText,
      sourceText: sourceBase
        ? `Sumber: ${sourceBase}`
        : `Rujukan: ${top.pasal}`
    };
  }

  function shouldAskClarification(cleanedQuery, tokens, results, intent) {
    if (!Array.isArray(results) || results.length < 2) return false;
    if (intent !== "umum") return false;
    if (!Array.isArray(tokens) || tokens.length === 0 || tokens.length > 2) return false;
    if (/^dafi-[a-z]+-\d+$/i.test(String(cleanedQuery || "").trim())) return false;
    return true;
  }

  function buildClarificationReply(rawQuery, results, metadata) {
    const topic = String(rawQuery || "").trim();
    const options = results.slice(0, 4).map((r) => {
      const baseLabel = cleanRuleTopic(r.judul);
      const label =
        r.tipe === "pelanggaran" && !/^(?:larangan|sanksi|konsekuensi|pelanggaran)/i.test(baseLabel)
          ? `Konsekuensi: ${baseLabel}`
          : baseLabel;
      return { label, ruleId: r.id };
    });

    const sekolah = (metadata && metadata.nama_sekolah) || "DAFI";
    const sumberDok = formatDisplayDocName(
      (metadata && metadata.sumber_dokumen) || `Tata Tertib Santri ${sekolah}`
    );

    return {
      leadText: `Terkait *${topic}*, apa yang ingin kamu ketahui?`,
      promptText: "Pilih salah satu topik di bawah ini, atau buka seluruh pasal terkait langsung:",
      options,
      sourceText: `Ditemukan ${results.length} pasal terkait pada ${sumberDok}.`
    };
  }

  function formatWhatsAppText(rule, metadata) {
    const lines = [];
    const displayPasal = formatDisplayPasal(rule.pasal);
    const displayJudul = cleanRuleTopic(rule.judul);
    lines.push(`*${displayPasal} — ${displayJudul}*`);
    lines.push(`_Topik: ${rule.kategori}_`);
    lines.push("");
    lines.push(rule.isi);

    const hasSanksi = typeof rule.sanksi === "string" && rule.sanksi.trim().length > 0;
    const hasPoin = typeof rule.poin === "number" && rule.poin > 0;
    const hasTingkat = typeof rule.tingkat === "string" && rule.tingkat.trim().length > 0;

    if (hasTingkat || hasSanksi || hasPoin) {
      lines.push("");
      if (hasTingkat) {
        lines.push(`*Tingkat:* ${rule.tingkat.trim()}`);
      }
      if (hasSanksi) {
        lines.push(`*Konsekuensi / Sanksi:* ${rule.sanksi.trim()}`);
      }
      if (hasPoin) {
        lines.push(`*Poin:* ${rule.poin} poin`);
      }
    }

    const { dokumen, halaman } = resolveSourceInfo(rule, metadata);
    if (dokumen || halaman) {
      const sourceParts = [dokumen, halaman].filter(Boolean);
      lines.push("");
      lines.push(`_(Sumber: ${sourceParts.join(" • ")})_`);
    }

    return lines.join("\n");
  }

  function formatWhatsAppSummary(rules, metadata) {
    return rules.map((r) => formatWhatsAppText(r, metadata)).join("\n\n---\n\n");
  }

  function validateDataset(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("Struktur root JSON harus berupa objek.");
    }
    if (!data.metadata || typeof data.metadata !== "object") {
      throw new Error("Objek 'metadata' tidak ditemukan pada JSON.");
    }
    if (!Array.isArray(data.aturan)) {
      throw new Error("Field 'aturan' harus berupa array daftar pasal.");
    }

    const seenIds = new Set();
    for (let i = 0; i < data.aturan.length; i += 1) {
      const item = data.aturan[i];
      if (!item || typeof item !== "object") {
        throw new Error(`Item aturan ke-${i + 1} bukan objek valid.`);
      }
      const required = ["id", "pasal", "kategori", "judul", "isi"];
      for (const field of required) {
        if (typeof item[field] !== "string" || !item[field].trim()) {
          throw new Error(
            `Aturan index ${i} (${item.id || "tanpa ID"}) kekurangan field wajib '${field}'.`
          );
        }
      }
      if (seenIds.has(item.id)) {
        throw new Error(`Terdapat ID aturan duplikat: '${item.id}'.`);
      }
      seenIds.add(item.id);
      if (!Array.isArray(item.kata_kunci)) {
        throw new Error(
          `Aturan '${item.id}' harus memiliki field 'kata_kunci' berupa array.`
        );
      }
    }
    return data;
  }

  function isSafePdfUrl(url) {
    if (typeof url !== "string") return false;
    const trimmed = url.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith("./") || trimmed.startsWith("/")) return true;
    try {
      const parsed = new URL(trimmed, "https://example.invalid");
      return parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch (_) {
      return false;
    }
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      FUSE_OPTIONS,
      preprocessQuery,
      extractCategories,
      matchCategoryCommand,
      searchRules,
      resolveSourceInfo,
      detectQueryIntent,
      shouldAskClarification,
      buildClarificationReply,
      buildGuideReply,
      buildConversationalReply,
      formatWhatsAppText,
      formatWhatsAppSummary,
      validateDataset,
      isSafePdfUrl
    };
  }

  if (typeof document === "undefined") {
    return;
  }

  // --------------------------------------------------------------------------
  // Browser UI Controller
  // --------------------------------------------------------------------------

  const state = {
    metadata: null,
    rules: [],
    categories: [],
    fuse: null,
    pdfAvailable: { main: true, archive: true },
    isOfflineMode: false,
    toastTimer: null,
    queryHistory: [],
    historyIndex: -1
  };

  const dom = {
    appTitle: document.getElementById("app-title"),
    docVersion: document.getElementById("doc-version"),
    pdfLink: document.getElementById("pdf-link"),
    pdfArchiveLink: document.getElementById("pdf-archive-link"),
    resetBtn: document.getElementById("reset-chat-btn"),
    themeToggleBtn: document.getElementById("theme-toggle-btn"),
    themeColorMeta: document.getElementById("theme-color-meta"),
    chatStream: document.getElementById("chat-stream"),
    quickChips: document.getElementById("quick-chips"),
    categoryToggleBtn: document.getElementById("category-toggle-btn"),
    categoryDrawer: document.getElementById("category-drawer"),
    drawerCloseBtn: document.getElementById("drawer-close-btn"),
    drawerCategories: document.getElementById("drawer-categories"),
    chatForm: document.getElementById("chat-form"),
    queryInput: document.getElementById("query-input"),
    sendBtn: document.getElementById("send-btn"),
    toast: document.getElementById("toast")
  };

  function showToast(message) {
    if (!dom.toast) return;
    dom.toast.textContent = message;
    dom.toast.hidden = false;
    if (state.toastTimer) {
      clearTimeout(state.toastTimer);
    }
    state.toastTimer = setTimeout(() => {
      dom.toast.hidden = true;
    }, 2400);
  }

  function scrollElementIntoView(el, block) {
    if (!el || !dom.chatStream) return;
    requestAnimationFrame(() => {
      const streamRect = dom.chatStream.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const targetTop =
        block === "end"
          ? dom.chatStream.scrollHeight
          : Math.max(0, dom.chatStream.scrollTop + (elRect.top - streamRect.top) - 10);
      if (typeof dom.chatStream.scrollTo === "function") {
        dom.chatStream.scrollTo({ top: targetTop, behavior: "smooth" });
      } else {
        dom.chatStream.scrollTop = targetTop;
      }
    });
  }

  function scrollToBottom() {
    requestAnimationFrame(() => {
      dom.chatStream.scrollTop = dom.chatStream.scrollHeight;
    });
  }

  function createSvgIcon(paths, size) {
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");

    for (const def of paths) {
      const el = document.createElementNS(svgNS, def.tag);
      for (const [k, v] of Object.entries(def.attrs)) {
        el.setAttribute(k, v);
      }
      svg.appendChild(el);
    }
    return svg;
  }

  function appendHighlightedText(parentEl, text, highlightTokens) {
    const str = String(text || "");
    if (!Array.isArray(highlightTokens) || highlightTokens.length === 0) {
      parentEl.textContent = str;
      return;
    }

    const validTokens = highlightTokens
      .filter((t) => typeof t === "string" && t.length >= 2)
      .sort((a, b) => b.length - a.length);

    if (validTokens.length === 0) {
      parentEl.textContent = str;
      return;
    }

    const pattern = new RegExp(`(${validTokens.map(escapeRegExp).join("|")})`, "gi");
    const parts = str.split(pattern);
    const frag = document.createDocumentFragment();

    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (!part) continue;
      if (i % 2 === 1) {
        const mark = document.createElement("mark");
        mark.className = "hl";
        mark.textContent = part;
        frag.appendChild(mark);
      } else {
        frag.appendChild(document.createTextNode(part));
      }
    }

    parentEl.appendChild(frag);
  }

  function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    }
    return fallbackCopy(text);
  }

  function fallbackCopy(text) {
    return new Promise((resolve, reject) => {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.top = "-9999px";
      document.body.appendChild(textarea);
      textarea.select();
      try {
        const ok = document.execCommand("copy");
        document.body.removeChild(textarea);
        if (ok) resolve();
        else reject(new Error("execCommand copy gagal"));
      } catch (err) {
        document.body.removeChild(textarea);
        reject(err);
      }
    });
  }

  function setDrawerOpen(open) {
    if (!dom.categoryDrawer || !dom.categoryToggleBtn) return;
    dom.categoryDrawer.hidden = !open;
    dom.categoryToggleBtn.setAttribute("aria-expanded", String(open));
  }

  function formatChatTime(dateObj) {
    const d = dateObj || new Date();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}.${mm}`;
  }

  function createDoubleCheckIcon() {
    return createSvgIcon(
      [
        { tag: "path", attrs: { d: "M18 6 7 17l-5-5" } },
        { tag: "path", attrs: { d: "m22 10-7.5 7.5L13 16" } }
      ],
      14
    );
  }

  function createBotMessageRow() {
    const row = document.createElement("div");
    row.className = "msg-row is-bot";

    const col = document.createElement("div");
    col.className = "msg-col";

    const bubble = document.createElement("div");
    bubble.className = "bubble bubble-bot";

    col.appendChild(bubble);
    row.appendChild(col);

    return { row, bubble };
  }

  function appendBotBubbleFooter(container) {
    const footer = document.createElement("div");
    footer.className = "wa-bubble-meta wa-meta-bot";
    const timeEl = document.createElement("span");
    timeEl.textContent = formatChatTime();
    footer.appendChild(timeEl);
    container.appendChild(footer);
  }

  function appendBotSenderHeader(container) {
    const senderEl = document.createElement("div");
    senderEl.className = "wa-sender-name";
    senderEl.textContent = "Asisten eTatib";
    container.appendChild(senderEl);
  }

  function appendUserBubble(text) {
    const row = document.createElement("div");
    row.className = "msg-row is-user";

    const col = document.createElement("div");
    col.className = "msg-col";

    const bubble = document.createElement("div");
    bubble.className = "bubble bubble-user";

    const textEl = document.createElement("span");
    textEl.className = "wa-user-text";
    textEl.textContent = text;

    const meta = document.createElement("span");
    meta.className = "wa-bubble-meta wa-meta-user";
    const timeEl = document.createElement("span");
    timeEl.textContent = formatChatTime();
    const ticks = document.createElement("span");
    ticks.className = "wa-ticks";
    ticks.setAttribute("aria-hidden", "true");
    ticks.appendChild(createDoubleCheckIcon());

    meta.appendChild(timeEl);
    meta.appendChild(ticks);

    bubble.appendChild(textEl);
    bubble.appendChild(meta);
    col.appendChild(bubble);
    row.appendChild(col);
    dom.chatStream.appendChild(row);
    return row;
  }

  function createCategoryChipsList(categories) {
    const list = document.createElement("div");
    list.className = "category-list";
    const frag = document.createDocumentFragment();

    for (const cat of categories) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "category-chip";

      const labelSpan = document.createElement("span");
      labelSpan.textContent = cat.name;

      const countSpan = document.createElement("span");
      countSpan.className = "category-count";
      countSpan.textContent = `(${cat.count})`;

      btn.appendChild(labelSpan);
      btn.appendChild(countSpan);

      btn.addEventListener("click", () => {
        setDrawerOpen(false);
        submitQuery(`Lihat semua: ${cat.name}`);
      });

      frag.appendChild(btn);
    }

    list.appendChild(frag);
    return list;
  }

  function appendDateDivider(label) {
    const divider = document.createElement("div");
    divider.className = "chat-date-divider";
    const pill = document.createElement("span");
    pill.textContent = label || "Hari ini";
    divider.appendChild(pill);
    dom.chatStream.appendChild(divider);
  }

  function appendWelcomeMessage() {
    if (dom.chatStream.children.length === 0) {
      appendDateDivider("Hari ini");
    }

    const { row, bubble } = createBotMessageRow();

    const card = document.createElement("div");
    card.className = "bot-intro-card";
    appendBotSenderHeader(card);

    const introText = document.createElement("p");
    introText.className = "bot-text";
    introText.textContent = "Selamat datang di eTatib DAFI. Apa yang ingin kamu ketahui?";

    const hintText = document.createElement("p");
    hintText.className = "bot-hint";
    hintText.textContent = "Ketik pertanyaan atau tekan tombol Pencarian Cepat di bawah.";

    card.appendChild(introText);
    card.appendChild(hintText);
    appendBotBubbleFooter(card);

    bubble.appendChild(card);
    row.appendChild(bubble);
    dom.chatStream.appendChild(row);
    scrollToBottom();
  }

  function appendErrorCard(title, detail) {
    const { row, bubble } = createBotMessageRow();

    const errCard = document.createElement("div");
    errCard.className = "error-card";

    const errTitle = document.createElement("p");
    errTitle.className = "error-title";
    errTitle.textContent = title;

    const errDesc = document.createElement("p");
    errDesc.className = "bot-text";
    errDesc.textContent =
      "Admin sekolah dapat memeriksa format berkas data/tata-tertib.json pada repositori.";

    errCard.appendChild(errTitle);
    errCard.appendChild(errDesc);

    if (detail) {
      const errDetail = document.createElement("pre");
      errDetail.className = "error-detail";
      errDetail.textContent = detail;
      errCard.appendChild(errDetail);
    }

    bubble.appendChild(errCard);
    row.appendChild(bubble);
    dom.chatStream.appendChild(row);
    scrollToBottom();
  }

  function createCopyIcon() {
    return createSvgIcon(
      [
        { tag: "rect", attrs: { x: "9", y: "9", width: "13", height: "13", rx: "2", ry: "2" } },
        { tag: "path", attrs: { d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" } }
      ],
      14
    );
  }

  function createCheckIcon() {
    return createSvgIcon(
      [{ tag: "polyline", attrs: { points: "20 6 9 17 4 12" } }],
      14
    );
  }

  function createRuleCard(rule, highlightTokens) {
    const card = document.createElement("article");
    card.className = "rule-card";
    const tipeValue =
      typeof rule.tipe === "string" && VALID_TIPE.has(rule.tipe.toLowerCase())
        ? rule.tipe.toLowerCase()
        : "";
    if (tipeValue) {
      card.setAttribute("data-tipe", tipeValue);
    }

    // Top Row: Pasal • Kategori (left) | Badges (right)
    const topRow = document.createElement("div");
    topRow.className = "card-top";

    const metaWrap = document.createElement("div");
    metaWrap.className = "card-meta";

    const displayPasal = formatDisplayPasal(rule.pasal);
    const pasalSpan = document.createElement("span");
    pasalSpan.className = "pasal-label";
    pasalSpan.textContent = displayPasal;

    const sepSpan = document.createElement("span");
    sepSpan.className = "meta-sep";
    sepSpan.textContent = "•";
    sepSpan.setAttribute("aria-hidden", "true");

    const kategoriBtn = document.createElement("button");
    kategoriBtn.type = "button";
    kategoriBtn.className = "kategori-link";
    kategoriBtn.title = `Lihat semua pasal topik ${rule.kategori}`;
    kategoriBtn.textContent = rule.kategori;
    kategoriBtn.addEventListener("click", () => {
      submitQuery(`Lihat semua: ${rule.kategori}`);
    });

    metaWrap.appendChild(pasalSpan);
    metaWrap.appendChild(sepSpan);
    metaWrap.appendChild(kategoriBtn);

    const badgesRight = document.createElement("div");
    badgesRight.className = "badges-right";

    const tingkatRaw =
      typeof rule.tingkat === "string" && rule.tingkat.trim() ? rule.tingkat.trim() : "";
    const skipRedundantPelanggaranBadge =
      tipeValue === "pelanggaran" && Boolean(tingkatRaw);

    if (tipeValue && !skipRedundantPelanggaranBadge) {
      const tipeBadge = document.createElement("span");
      tipeBadge.className = `badge badge-tipe badge-tipe-${tipeValue}`;
      tipeBadge.textContent = tipeValue;
      badgesRight.appendChild(tipeBadge);
    }

    if (tingkatRaw) {
      const lowerTingkat = tingkatRaw.toLowerCase();
      let tingkatClass = "badge-tingkat-ringan";
      if (lowerTingkat.includes("berat")) {
        tingkatClass = "badge-tingkat-berat";
      } else if (lowerTingkat.includes("sedang")) {
        tingkatClass = "badge-tingkat-sedang";
      }
      const tingkatBadge = document.createElement("span");
      tingkatBadge.className = `badge ${tingkatClass}`;
      tingkatBadge.textContent =
        tipeValue === "pelanggaran" && !/pelanggaran/i.test(displayPasal)
          ? `Pelanggaran • ${tingkatRaw}`
          : tingkatRaw;
      badgesRight.appendChild(tingkatBadge);
    }

    if (typeof rule.poin === "number" && rule.poin > 0) {
      const poinBadge = document.createElement("span");
      poinBadge.className = "badge badge-poin";
      poinBadge.textContent = `${rule.poin} Poin`;
      badgesRight.appendChild(poinBadge);
    }

    topRow.appendChild(metaWrap);
    topRow.appendChild(badgesRight);

    // Title & Body (with XSS-safe match highlighting)
    const displayJudul = cleanRuleTopic(rule.judul);
    const titleEl = document.createElement("h2");
    titleEl.className = "rule-title";
    appendHighlightedText(titleEl, displayJudul, highlightTokens);

    const bodyEl = document.createElement("p");
    bodyEl.className = "rule-body";
    appendHighlightedText(bodyEl, rule.isi, highlightTokens);

    card.appendChild(topRow);
    card.appendChild(titleEl);
    card.appendChild(bodyEl);

    // Optional Sanksi Block
    if (typeof rule.sanksi === "string" && rule.sanksi.trim()) {
      const sanksiBox = document.createElement("div");
      sanksiBox.className = "sanksi-box";

      const sanksiLabel = document.createElement("span");
      sanksiLabel.className = "sanksi-label";
      sanksiLabel.textContent = "Konsekuensi / Sanksi";

      const sanksiText = document.createElement("span");
      appendHighlightedText(sanksiText, rule.sanksi.trim(), highlightTokens);

      sanksiBox.appendChild(sanksiLabel);
      sanksiBox.appendChild(sanksiText);
      card.appendChild(sanksiBox);
    }

    // Source Document & Page Citation
    const { dokumen, halaman, rawHalaman } = resolveSourceInfo(rule, state.metadata);
    if (dokumen || halaman) {
      const sourceLine = document.createElement("div");
      sourceLine.className = "source-line";

      const docIcon = createSvgIcon(
        [
          { tag: "path", attrs: { d: "M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" } },
          { tag: "polyline", attrs: { points: "14 2 14 8 20 8" } }
        ],
        14
      );

      const sourceSpan = document.createElement("span");
      sourceSpan.className = "source-text";
      const labelStrong = document.createElement("strong");
      labelStrong.textContent = "Sumber: ";
      const citationText = document.createTextNode(
        [dokumen, halaman].filter(Boolean).join(" • ")
      );

      sourceSpan.appendChild(labelStrong);
      sourceSpan.appendChild(citationText);
      sourceLine.appendChild(docIcon);
      sourceLine.appendChild(sourceSpan);
      card.appendChild(sourceLine);
    }

    // Footer: Rule ID & Copy for WhatsApp Button
    const footer = document.createElement("div");
    footer.className = "card-footer";

    const idSpan = document.createElement("span");
    idSpan.className = "rule-id";
    idSpan.textContent = rule.id;

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "copy-btn";
    copyBtn.setAttribute("aria-label", `Salin ${rule.pasal} untuk WhatsApp`);

    const copyLabel = document.createElement("span");
    copyLabel.textContent = "Salin Pasal";
    copyBtn.appendChild(createCopyIcon());
    copyBtn.appendChild(copyLabel);

    let resetCopyTimer = null;
    copyBtn.addEventListener("click", () => {
      const formatted = formatWhatsAppText(rule, state.metadata);
      copyTextToClipboard(formatted)
        .then(() => {
          copyBtn.classList.add("is-copied");
          copyLabel.textContent = "Tersalin";
          copyBtn.replaceChildren(createCheckIcon(), copyLabel);
          showToast("Pasal tersalin dalam format WhatsApp");

          if (resetCopyTimer) clearTimeout(resetCopyTimer);
          resetCopyTimer = setTimeout(() => {
            copyBtn.classList.remove("is-copied");
            copyLabel.textContent = "Salin Pasal";
            copyBtn.replaceChildren(createCopyIcon(), copyLabel);
          }, 2000);
        })
        .catch(() => {
          showToast("Gagal menyalin teks ke clipboard");
        });
    });

    const footerActions = document.createElement("div");
    footerActions.className = "card-footer-actions";

    const pdfPage = extractPdfPageNumber(rawHalaman);
    if (pdfPage && state.metadata && isSafePdfUrl(state.metadata.tautan_pdf)) {
      const openPageLink = document.createElement("a");
      openPageLink.className = "pdf-page-btn";
      openPageLink.href = `${state.metadata.tautan_pdf.trim()}#page=${pdfPage}`;
      openPageLink.target = "_blank";
      openPageLink.rel = "noopener noreferrer";
      openPageLink.textContent = `Buka PDF Hal. ${pdfPage}`;
      footerActions.appendChild(openPageLink);
    }

    footerActions.appendChild(copyBtn);
    footer.appendChild(idSpan);
    footer.appendChild(footerActions);
    card.appendChild(footer);

    return card;
  }

  function createConversationalCard(reply) {
    const card = document.createElement("div");
    card.className = "bot-answer-card";
    appendBotSenderHeader(card);

    if (reply.leadText) {
      const leadEl = document.createElement("p");
      leadEl.className = "bot-answer-lead";
      leadEl.textContent = reply.leadText;
      card.appendChild(leadEl);
    }

    const textEl = document.createElement("p");
    textEl.className = "bot-answer-text";
    appendInlineFormattedText(textEl, reply.answerText);
    card.appendChild(textEl);

    if (reply.noteText) {
      const noteEl = document.createElement("p");
      noteEl.className = "bot-answer-note";
      noteEl.textContent = reply.noteText;
      card.appendChild(noteEl);
    }

    if (reply.sourceText) {
      const srcEl = document.createElement("div");
      srcEl.className = "bot-answer-source";
      srcEl.textContent = reply.sourceText;
      card.appendChild(srcEl);
    }

    appendBotBubbleFooter(card);
    return card;
  }

  function appendRefsDrawer(bubble, summaryText, results, highlightTokens, initialLimit, expandByDefault, toggleButtonLabel) {
    const refsWrap = document.createElement("div");
    refsWrap.className = "bot-refs-wrap";
    const isExpandedInit = Boolean(expandByDefault);
    refsWrap.hidden = !isExpandedInit;

    if (!isExpandedInit) {
      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "toggle-refs-btn";
      toggleBtn.setAttribute("aria-expanded", "false");

      const docIcon = createSvgIcon(
        [
          { tag: "path", attrs: { d: "M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" } },
          { tag: "polyline", attrs: { points: "14 2 14 8 20 8" } },
          { tag: "path", attrs: { d: "M8 13h8" } },
          { tag: "path", attrs: { d: "M8 17h5" } }
        ],
        15
      );
      const labelSpan = document.createElement("span");
      const closedLabel = toggleButtonLabel || `Lihat Bunyi Pasal Resmi (${results.length})`;
      labelSpan.textContent = closedLabel;

      toggleBtn.appendChild(docIcon);
      toggleBtn.appendChild(labelSpan);

      toggleBtn.addEventListener("click", () => {
        const nextOpen = refsWrap.hidden;
        refsWrap.hidden = !nextOpen;
        toggleBtn.setAttribute("aria-expanded", String(nextOpen));
        toggleBtn.classList.toggle("is-open", nextOpen);
        labelSpan.textContent = nextOpen ? "Tutup Bunyi Pasal Resmi" : closedLabel;
        if (nextOpen) {
          scrollElementIntoView(refsWrap, "start");
        }
      });

      bubble.appendChild(toggleBtn);
    }

    const summaryRow = document.createElement("div");
    summaryRow.className = "bot-summary-row";

    const summaryEl = document.createElement("p");
    summaryEl.className = "bot-summary";
    summaryEl.textContent = summaryText;
    summaryRow.appendChild(summaryEl);

    const limit = typeof initialLimit === "number" && initialLimit > 0 ? initialLimit : 2;
    const shownCount = Math.min(results.length, limit);

    if (results.length > 1) {
      const copyAllBtn = document.createElement("button");
      copyAllBtn.type = "button";
      copyAllBtn.className = "copy-all-btn";
      copyAllBtn.textContent = `Salin ${shownCount} teratas`;
      copyAllBtn.addEventListener("click", () => {
        const text = formatWhatsAppSummary(results.slice(0, shownCount), state.metadata);
        copyTextToClipboard(text)
          .then(() => showToast(`${shownCount} pasal tersalin untuk WhatsApp`))
          .catch(() => showToast("Gagal menyalin teks"));
      });
      summaryRow.appendChild(copyAllBtn);
    }

    const stack = document.createElement("div");
    stack.className = "cards-stack";

    const frag = document.createDocumentFragment();
    for (let i = 0; i < shownCount; i += 1) {
      frag.appendChild(createRuleCard(results[i], highlightTokens));
    }
    stack.appendChild(frag);

    refsWrap.appendChild(summaryRow);
    refsWrap.appendChild(stack);

    if (results.length > shownCount) {
      const remaining = results.length - shownCount;
      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "show-more-btn";
      moreBtn.textContent = `Tampilkan ${remaining} pasal terkait lainnya`;

      moreBtn.addEventListener("click", () => {
        const moreFrag = document.createDocumentFragment();
        for (let i = shownCount; i < results.length; i += 1) {
          moreFrag.appendChild(createRuleCard(results[i], highlightTokens));
        }
        stack.appendChild(moreFrag);
        moreBtn.remove();
      });

      refsWrap.appendChild(moreBtn);
    }

    bubble.appendChild(refsWrap);
  }

  function appendBotResults(summaryText, results, anchorRow, highlightTokens, reply, initialLimit, expandByDefault) {
    const { row, bubble } = createBotMessageRow();

    if (reply) {
      bubble.appendChild(createConversationalCard(reply));
    }

    appendRefsDrawer(bubble, summaryText, results, highlightTokens, initialLimit, expandByDefault);
    dom.chatStream.appendChild(row);
    // Scroll to the user's question so the reply starts cleanly in view
    scrollElementIntoView(anchorRow || row, "start");
  }

  function appendClarificationResponse(clarify, results, anchorRow, highlightTokens) {
    const { row, bubble } = createBotMessageRow();
    const card = document.createElement("div");
    card.className = "bot-answer-card";
    appendBotSenderHeader(card);

    const leadEl = document.createElement("p");
    leadEl.className = "bot-answer-text";
    appendInlineFormattedText(leadEl, clarify.leadText);
    card.appendChild(leadEl);

    if (clarify.promptText) {
      const promptEl = document.createElement("p");
      promptEl.className = "bot-answer-note";
      promptEl.textContent = clarify.promptText;
      card.appendChild(promptEl);
    }

    if (Array.isArray(clarify.options) && clarify.options.length > 0) {
      const optsWrap = document.createElement("div");
      optsWrap.className = "clarify-options";
      for (const opt of clarify.options) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "clarify-chip";
        btn.textContent = opt.label;
        btn.addEventListener("click", () => {
          submitQuery(opt.label, { targetRuleId: opt.ruleId });
        });
        optsWrap.appendChild(btn);
      }
      card.appendChild(optsWrap);
    }

    if (clarify.sourceText) {
      const srcEl = document.createElement("div");
      srcEl.className = "bot-answer-source";
      srcEl.textContent = clarify.sourceText;
      card.appendChild(srcEl);
    }

    appendBotBubbleFooter(card);
    bubble.appendChild(card);

    appendRefsDrawer(
      bubble,
      `Rincian ${results.length} pasal terkait:`,
      results,
      highlightTokens,
      MAX_INITIAL_RESULTS,
      false,
      `Lihat Semua Bunyi Pasal (${results.length})`
    );

    dom.chatStream.appendChild(row);
    scrollElementIntoView(anchorRow || row, "start");
  }

  function appendGuideResponse(guide, anchorRow) {
    const { row, bubble } = createBotMessageRow();
    const card = document.createElement("div");
    card.className = "bot-answer-card";
    appendBotSenderHeader(card);

    const leadEl = document.createElement("p");
    leadEl.className = "bot-answer-lead";
    leadEl.textContent = guide.leadText;
    card.appendChild(leadEl);

    const introEl = document.createElement("p");
    introEl.className = "bot-answer-text";
    introEl.textContent = guide.introText;
    card.appendChild(introEl);

    for (const sec of guide.sections) {
      const secTitle = document.createElement("p");
      secTitle.className = "bot-guide-heading";
      secTitle.textContent = sec.title;
      card.appendChild(secTitle);

      const ul = document.createElement("ul");
      ul.className = "bot-guide-list";
      for (const itemText of sec.items) {
        const li = document.createElement("li");
        li.textContent = itemText;
        ul.appendChild(li);
      }
      card.appendChild(ul);
    }

    if (Array.isArray(guide.examples) && guide.examples.length > 0) {
      const exRow = document.createElement("div");
      exRow.className = "guide-examples";
      for (const sample of guide.examples) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "guide-example-chip";
        btn.textContent = sample;
        btn.addEventListener("click", () => {
          submitQuery(sample);
        });
        exRow.appendChild(btn);
      }
      card.appendChild(exRow);
    }

    if (guide.sourceText) {
      const srcEl = document.createElement("div");
      srcEl.className = "bot-answer-source";
      srcEl.textContent = guide.sourceText;
      card.appendChild(srcEl);
    }

    appendBotBubbleFooter(card);
    bubble.appendChild(card);
    row.appendChild(bubble);
    dom.chatStream.appendChild(row);
    scrollElementIntoView(anchorRow || row, "start");
  }

  function appendConversationalNote(messageText, anchorRow, showCategories) {
    const { row, bubble } = createBotMessageRow();

    const card = document.createElement("div");
    card.className = "bot-intro-card";
    appendBotSenderHeader(card);

    const msg = document.createElement("p");
    msg.className = "bot-text";
    msg.textContent = messageText;
    card.appendChild(msg);

    if (showCategories && state.categories.length > 0) {
      card.appendChild(createCategoryChipsList(state.categories));
    }
    appendBotBubbleFooter(card);

    bubble.appendChild(card);
    row.appendChild(bubble);
    dom.chatStream.appendChild(row);
    scrollElementIntoView(anchorRow || row, "start");
  }

  function appendZeroResultFallback(rawQuery, anchorRow) {
    appendConversationalNote(
      `Maaf, saya belum menemukan pasal yang pas untuk "${rawQuery}" di dokumen tata tertib. Coba tanyakan dengan kata kunci singkat (misal: "bolehkah bawa hp", "sanksi telat", "seragam") atau tekan tombol Pencarian Cepat di bawah.`,
      anchorRow,
      false
    );
  }

  function submitQuery(rawText, options) {
    const query = String(rawText || "").trim();
    if (!query || !state.fuse) return;

    const opts = options || {};
    setDrawerOpen(false);

    if (state.queryHistory[state.queryHistory.length - 1] !== query) {
      state.queryHistory.push(query);
      if (state.queryHistory.length > 30) {
        state.queryHistory.shift();
      }
    }
    state.historyIndex = state.queryHistory.length;

    const userRow = appendUserBubble(query);

    if (opts.targetRuleId) {
      const targetRule = state.rules.find((r) => r.id === opts.targetRuleId);
      if (targetRule) {
        const reply = buildConversationalReply(query, [targetRule], state.metadata);
        appendBotResults("Rujukan pasal resmi:", [targetRule], userRow, [], reply);
        return;
      }
    }

    const matchedCat = matchCategoryCommand(query, state.categories);
    if (matchedCat) {
      const catRules = state.rules.filter(
        (r) => r.kategori.trim().toLowerCase() === matchedCat.toLowerCase()
      );
      const reply = buildConversationalReply(query, catRules, state.metadata, {
        categoryName: matchedCat
      });
      appendBotResults(
        `Rincian ${catRules.length} pasal pada Pencarian Cepat "${matchedCat}":`,
        catRules,
        userRow,
        [],
        reply,
        MAX_INITIAL_RESULTS,
        true
      );
      return;
    }

    const intent = detectQueryIntent(query);
    if (intent === "panduan") {
      const guide = buildGuideReply(state.categories, state.metadata, state.rules.length);
      appendGuideResponse(guide, userRow);
      return;
    }
    if (intent === "sapaan") {
      appendConversationalNote(
        "Wa'alaikumussalam / Halo! Silakan ketik pertanyaan Anda (misal: \"Apa yang bisa saya tanyakan?\", \"bolehkah bawa hp\") atau tekan tombol Pencarian Cepat di bawah.",
        userRow,
        false
      );
      return;
    }
    if (intent === "terima_kasih") {
      appendConversationalNote(
        "Sama-sama, semoga informasinya membantu! Jika ada pasal atau ketentuan lain yang ingin dicek, silakan ketik pertanyaan Anda kapan saja.",
        userRow,
        false
      );
      return;
    }

    const { cleaned, tokens } = preprocessQuery(query);
    const results = searchRules(state.fuse, query, state.rules);
    if (results.length === 0) {
      appendZeroResultFallback(query, userRow);
      return;
    }

    if (shouldAskClarification(cleaned, tokens, results, intent)) {
      const clarify = buildClarificationReply(query, results, state.metadata);
      appendClarificationResponse(clarify, results, userRow, tokens);
      return;
    }

    const reply = buildConversationalReply(query, results, state.metadata);
    const summary =
      results.length === 1
        ? "Rujukan pasal resmi:"
        : `Rincian ${results.length} pasal relevan (diurutkan dari yang paling sesuai):`;
    appendBotResults(summary, results, userRow, tokens, reply);
  }

  function renderQuickChips(chips) {
    dom.quickChips.replaceChildren();
    if (!Array.isArray(chips) || chips.length === 0) return;

    const frag = document.createDocumentFragment();
    for (const label of chips) {
      if (typeof label !== "string" || !label.trim()) continue;
      const cleanLabel = label.trim();
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "quick-chip";
      btn.textContent = cleanLabel;
      btn.addEventListener("click", () => {
        submitQuery(cleanLabel);
      });
      frag.appendChild(btn);
    }
    dom.quickChips.appendChild(frag);
  }

  function setupPdfLink(linkEl, rawUrl, availabilityKey, unavailableTitle) {
    if (!linkEl) return;
    if (!isSafePdfUrl(rawUrl)) {
      linkEl.classList.add("hidden");
      return;
    }

    const pdfUrl = rawUrl.trim();
    linkEl.href = pdfUrl;
    linkEl.classList.remove("hidden");

    if (root.location && /^https?:$/i.test(root.location.protocol)) {
      fetch(pdfUrl, { method: "HEAD" })
        .then((res) => {
          if (!res.ok) {
            state.pdfAvailable[availabilityKey] = false;
            linkEl.classList.add("is-unavailable");
            linkEl.title = unavailableTitle;
          }
        })
        .catch(() => {});
    }
  }

  function configureHeader(metadata) {
    const title = metadata.judul_dokumen || "Tata Tertib Santri";
    const sekolah = metadata.nama_sekolah || "";
    const versi = metadata.versi || "";
    const updated = metadata.terakhir_diperbarui
      ? `Disahkan ${metadata.terakhir_diperbarui}`
      : "";

    dom.appTitle.textContent = title;
    document.title = sekolah ? `${title} — ${sekolah}` : title;

    const subtitleParts = ["online", sekolah, versi, updated].filter(Boolean);
    if (state.isOfflineMode) {
      subtitleParts.push("Mode Offline");
    }
    dom.docVersion.textContent =
      subtitleParts.length > 0 ? subtitleParts.join(" • ") : "Dokumen aktif";

    setupPdfLink(
      dom.pdfLink,
      metadata.tautan_pdf,
      "main",
      "Dokumen PDF resmi belum diunggah"
    );
    setupPdfLink(
      dom.pdfArchiveLink,
      metadata.tautan_pdf_arsip,
      "archive",
      "Arsip PDF versi 2024 belum diunggah"
    );
  }

  function syncThemeMeta() {
    if (!dom.themeColorMeta) return;
    const isDark = document.documentElement.classList.contains("dark");
    dom.themeColorMeta.setAttribute("content", isDark ? "#0F172A" : "#F8FAFC");
  }

  function toggleTheme() {
    const isDark = document.documentElement.classList.toggle("dark");
    try {
      if (root.localStorage) {
        root.localStorage.setItem("maheda_portfolio_theme", isDark ? "dark" : "light");
      }
    } catch (_) {}
    syncThemeMeta();
  }

  function resetChat() {
    setDrawerOpen(false);
    dom.chatStream.replaceChildren();
    if (state.fuse) {
      appendWelcomeMessage();
    }
  }

  function bindEvents() {
    dom.chatForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const val = dom.queryInput.value.trim();
      if (!val) return;
      dom.queryInput.value = "";
      submitQuery(val);
    });

    dom.resetBtn.addEventListener("click", () => {
      resetChat();
      dom.queryInput.focus();
      showToast("Percakapan dibersihkan");
    });

    if (dom.themeToggleBtn) {
      dom.themeToggleBtn.addEventListener("click", toggleTheme);
    }
    syncThemeMeta();

    [
      [dom.pdfLink, "main", "Berkas PDF resmi belum tersedia di folder assets/"],
      [dom.pdfArchiveLink, "archive", "Arsip PDF versi 2024 belum tersedia di folder assets/"]
    ].forEach(([el, key, msg]) => {
      if (!el) return;
      el.addEventListener("click", (event) => {
        if (!state.pdfAvailable[key]) {
          event.preventDefault();
          showToast(msg);
        }
      });
    });

    if (dom.categoryToggleBtn) {
      dom.categoryToggleBtn.addEventListener("click", () => {
        const isOpen = !dom.categoryDrawer.hidden;
        setDrawerOpen(!isOpen);
      });
    }

    if (dom.drawerCloseBtn) {
      dom.drawerCloseBtn.addEventListener("click", () => {
        setDrawerOpen(false);
      });
    }

    document.addEventListener("click", (event) => {
      if (!dom.categoryDrawer || dom.categoryDrawer.hidden) return;
      const target = event.target;
      if (
        !dom.categoryDrawer.contains(target) &&
        !(dom.categoryToggleBtn && dom.categoryToggleBtn.contains(target))
      ) {
        setDrawerOpen(false);
      }
    });

    dom.queryInput.addEventListener("keydown", (event) => {
      if (state.queryHistory.length === 0) return;
      if (event.key === "ArrowUp") {
        event.preventDefault();
        state.historyIndex = Math.max(0, state.historyIndex - 1);
        dom.queryInput.value = state.queryHistory[state.historyIndex] || "";
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        state.historyIndex = Math.min(state.queryHistory.length, state.historyIndex + 1);
        dom.queryInput.value =
          state.historyIndex < state.queryHistory.length
            ? state.queryHistory[state.historyIndex]
            : "";
      }
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && dom.categoryDrawer && !dom.categoryDrawer.hidden) {
        setDrawerOpen(false);
        return;
      }
      if (
        event.key === "/" &&
        document.activeElement !== dom.queryInput &&
        !dom.queryInput.disabled
      ) {
        event.preventDefault();
        dom.queryInput.focus();
      }
    });
  }

  function saveCache(rawText) {
    try {
      if (root.localStorage) {
        root.localStorage.setItem(CACHE_STORAGE_KEY, rawText);
      }
    } catch (_) {}
  }

  function loadCache() {
    try {
      return root.localStorage ? root.localStorage.getItem(CACHE_STORAGE_KEY) : null;
    } catch (_) {
      return null;
    }
  }

  async function loadDataset() {
    try {
      const response = await fetch(DATA_URL, { cache: "no-cache" });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} saat mengambil ${DATA_URL}`);
      }
      const rawText = await response.text();
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch (parseErr) {
        throw new Error(`Format JSON tidak valid: ${parseErr.message}`);
      }
      const validated = validateDataset(parsed);
      saveCache(rawText);
      return validated;
    } catch (networkOrJsonErr) {
      // Only fall back to offline cache on network/fetch error (not broken JSON syntax on live server)
      if (networkOrJsonErr.message.startsWith("Format JSON") || networkOrJsonErr.message.startsWith("Aturan")) {
        throw networkOrJsonErr;
      }
      const cachedRaw = loadCache();
      if (cachedRaw) {
        state.isOfflineMode = true;
        return validateDataset(JSON.parse(cachedRaw));
      }
      throw networkOrJsonErr;
    }
  }

  function registerServiceWorker() {
    if (
      "serviceWorker" in navigator &&
      root.location &&
      /^https?:$/i.test(root.location.protocol)
    ) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
  }

  async function init() {
    bindEvents();
    registerServiceWorker();

    if (typeof root.Fuse !== "function") {
      dom.docVersion.textContent = "Gagal memuat mesin pencari";
      appendErrorCard(
        "Pustaka Fuse.js gagal dimuat",
        "Pastikan berkas ./lib/fuse.min.js tersedia dan dapat diakses."
      );
      return;
    }

    try {
      const data = await loadDataset();
      state.metadata = data.metadata;
      state.rules = data.aturan;
      state.categories = extractCategories(state.rules);
      state.fuse = new root.Fuse(state.rules, FUSE_OPTIONS);

      configureHeader(state.metadata);
      renderQuickChips(state.metadata.quick_chips);

      if (dom.drawerCategories && state.categories.length > 0) {
        dom.drawerCategories.replaceChildren(createCategoryChipsList(state.categories));
        dom.categoryToggleBtn.disabled = false;
      }

      dom.queryInput.disabled = false;
      dom.sendBtn.disabled = false;
      appendWelcomeMessage();
    } catch (err) {
      dom.docVersion.textContent = "Terjadi kesalahan data";
      appendErrorCard("Gagal memuat data tata tertib", err.message);
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})(typeof window !== "undefined" ? window : globalThis);
