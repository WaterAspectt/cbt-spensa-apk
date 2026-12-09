import { ref, get, set, update, onValue, query, orderByChild, equalTo } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { db } from "./firebase-config.js";

let activeSession = null;
let rawSessionQuestions = [];
let examQuestions = [];
let participantId = "";
let studentInfo = { nama: "", kelas: "", absen: "" };
let answers = {};
let flagged = {};
let currentIndex = 0;
let examEndTime = 0;
let timerInterval = null;
let violationCount = 0;
let isExamRunning = false;
let isLocked = false;
let unsubParticipant = null;
let unsubSession = null;
let lastViolationTs = 0;
let lastLagLogTs = 0;
let essaySyncTimer = null;

let participantClientKey = "";
let failedTokenAttempts = 0;
let tokenLockUntil = 0;
let studentActivityLogs = [];

// Status koneksi & detektor nge-lag
let firebaseConnected = true;
let wasDisconnected = false;
let currentSyncLagMs = 0;
let isSyncStuck = false;
let syncWatchdogTimer = null;

let desiredNativeLock = false;
let blurGraceTimer = null;

let proctorFailCount = 0;
let proctorLockUntil = 0;
let unlockToastTimer = null;

async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text || ""));
  const hashBuf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function showExamUnlockToast(msg) {
  const el = document.getElementById("examUnlockToast");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(unlockToastTimer);
  unlockToastTimer = setTimeout(() => el.classList.add("hidden"), 4500);
}

window.__spensaAndroidPinNotice = (needPin) => {
  const banner = document.getElementById("androidPinBanner");
  if (!banner) return;
  banner.classList.toggle("hidden", !Boolean(needPin) || !isExamRunning);
};


function isNativeDesktopOrAndroid() {
  const ua = navigator.userAgent || "";
  return Boolean(
    window.pywebview ||
    window.SpensaAndroid ||
    /SpensaCBT-Desktop|SpensaCBT-Android/i.test(ua)
  );
}

function setNativeExamLock(locked) {
  const flag = Boolean(locked);
  desiredNativeLock = flag;
  try {
    if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.set_exam_active === "function") {
      Promise.resolve(window.pywebview.api.set_exam_active(flag)).catch(() => {});
    }
  } catch {}
  try {
    if (window.SpensaAndroid && typeof window.SpensaAndroid.setExamLocked === "function") {
      window.SpensaAndroid.setExamLocked(flag);
    }
  } catch {}
}

window.addEventListener("pywebviewready", () => {
  setNativeExamLock(desiredNativeLock);
});

function requestNativeAppExit() {
  if (isExamRunning) return;
  setNativeExamLock(false);
  try {
    if (window.pywebview && window.pywebview.api) {
      if (typeof window.pywebview.api.exit_app === "function") {
        window.pywebview.api.exit_app();
        return;
      }
      if (typeof window.pywebview.api.force_exit_after_done === "function") {
        window.pywebview.api.force_exit_after_done();
        return;
      }
    }
  } catch {}
  try {
    if (window.SpensaAndroid && typeof window.SpensaAndroid.exitApp === "function") {
      window.SpensaAndroid.exitApp();
      return;
    }
  } catch {}
  window.close();
}

function pushStudentLog(tipe, aksi, detail, syncNow = false) {
  const entry = {
    waktu: Date.now(),
    tipe: tipe || "info",
    aksi: String(aksi || "Aktivitas"),
    detail: String(detail || "-")
  };
  studentActivityLogs.unshift(entry);
  if (studentActivityLogs.length > 80) {
    studentActivityLogs = studentActivityLogs.slice(0, 80);
  }
  saveDraftLocally();
  if (syncNow && isExamRunning) {
    syncAllToServer();
  }
}

function makeDeterministicPesertaId(kelas, absen, nama) {
  const cleanK = String(kelas || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  const cleanA = String(Number(absen) || 0).padStart(2, "0");
  const cleanN = String(nama || "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
  return `P_${cleanK}_${cleanA}_${cleanN || "SISWA"}`;
}

function buildOrderedQuestionsForStudent(rawList, shouldShuffle, seedStr) {
  const indexed = rawList.map((q, idx) => ({
    ...q,
    origIdx: typeof q.origIdx === "number" ? q.origIdx : idx
  }));
  if (!shouldShuffle || indexed.length <= 1) return indexed;

  let h = 2166136261 >>> 0;
  const s = String(seedStr || "SPENSA");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const nextRand = () => {
    h += 0x6D2B79F5;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const arr = [...indexed];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

async function findSessionByToken(tok) {
  try {
    const qRef = query(ref(db, "sesi_ujian"), orderByChild("token"), equalTo(tok));
    const snap = await get(qRef);
    if (snap.exists()) {
      const entries = Object.entries(snap.val()).map(([id, v]) => ({ id, ...v }));
      if (entries.length) return entries[0];
    }
  } catch {}
  const snapAll = await get(ref(db, "sesi_ujian"));
  const all = snapAll.exists() ? Object.entries(snapAll.val()).map(([id, v]) => ({ id, ...v })) : [];
  return all.find((s) => String(s.token || "").toUpperCase() === tok) || null;
}

function generateClientKey() {
  const arr = new Uint8Array(16);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

function safeImgSrc(src) {
  const s = String(src || "").trim();
  if (/^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(s)) return s;
  if (/^https:\/\//i.test(s)) return esc(s);
  return "";
}

const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function detectDevice() {
  const ua = navigator.userAgent || "";
  if (/SpensaCBT-Android/i.test(ua) || window.SpensaAndroid) return "Aplikasi CBT Android (.apk)";
  if (/SpensaCBT-Desktop/i.test(ua) || window.pywebview) return "Aplikasi CBT PC (.exe)";
  if (/Android/i.test(ua)) return "HP Android";
  if (/iPhone|iPad|iPod/i.test(ua)) return "iPhone / iPad";
  if (/Windows/i.test(ua)) return "Laptop / PC Windows";
  if (/Mac/i.test(ua)) return "MacBook / Mac";
  return "Perangkat Web";
}

function showStudentAlert(type, msg) {
  const el = document.getElementById("studentAlert");
  el.className = `alert alert-${type}`;
  el.textContent = msg;
  el.classList.remove("hidden");
}
function hideStudentAlert() { document.getElementById("studentAlert").classList.add("hidden"); }

function showLobbyStep(stepId) {
  ["stepIdentity", "stepToken", "stepDone"].forEach((id) => {
    document.getElementById(id).classList.toggle("hidden", id !== stepId);
  });

  const stepper = document.getElementById("lobbyStepper");
  const p1 = document.getElementById("stepperPill1");
  const p2 = document.getElementById("stepperPill2");
  if (stepper && p1 && p2) {
    stepper.classList.toggle("hidden", stepId === "stepDone");
    p1.className = "cbt-step-pill" + (stepId === "stepIdentity" ? " is-active" : (stepId === "stepToken" ? " is-done" : ""));
    p2.className = "cbt-step-pill" + (stepId === "stepToken" ? " is-active" : "");
  }

  // Di seluruh halaman lobby (sebelum masuk ujian atau sesudah selesai), aplikasi bebas keluar!
  if (!isExamRunning) {
    setNativeExamLock(false);
  }
}

function updateNetworkAndLagUi() {
  const browserOnline = navigator.onLine;
  const isDisconnected = !browserOnline || !firebaseConnected;
  const isLagging = !isDisconnected && (isSyncStuck || currentSyncLagMs > 1800);

  ["lobbyNetBadge", "examNetStatus"].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (isDisconnected) {
      el.className = "badge badge-danger";
      el.textContent = "Terputus / Offline";
    } else if (isLagging) {
      el.className = "badge badge-warning";
      el.textContent = currentSyncLagMs > 0 ? `Ngelag (${currentSyncLagMs} ms)` : "Koneksi Lambat (Ngelag)";
    } else {
      el.className = "badge badge-success";
      el.textContent = "Online Stabil";
    }
  });

  const banner = document.getElementById("examLagBanner");
  const bannerTxt = document.getElementById("examLagBannerText");
  if (!banner || !bannerTxt) return;

  if (isDisconnected) {
    banner.classList.remove("hidden", "is-lagging");
    bannerTxt.textContent = "PERINGATAN: Koneksi internet Anda terputus! Jawaban tetap tersimpan di perangkat dan akan otomatis terkirim saat sinyal kembali.";
    if (isExamRunning && !wasDisconnected) {
      wasDisconnected = true;
      pushStudentLog("warn", "Jaringan Terputus", "Koneksi internet siswa terputus saat mengerjakan ujian.", false);
    }
  } else if (isLagging) {
    banner.classList.remove("hidden");
    banner.classList.add("is-lagging");
    bannerTxt.textContent = "PERINGATAN: Koneksi internet Anda sedang lambat / ngelag. Jangan tutup aplikasi, sistem sedang menyinkronkan jawaban Anda.";
    const now = Date.now();
    if (isExamRunning && now - lastLagLogTs > 25000) {
      lastLagLogTs = now;
      pushStudentLog("warn", "Jaringan Ngelag", `Sinkronisasi lambat (${currentSyncLagMs > 0 ? `${currentSyncLagMs} ms` : ">2200 ms"}).`, false);
    }
  } else {
    banner.classList.add("hidden");
    banner.classList.remove("is-lagging");
    if (isExamRunning && wasDisconnected) {
      wasDisconnected = false;
      pushStudentLog("info", "Jaringan Kembali Online", "Koneksi internet siswa kembali tersambung ke server.", false);
    }
  }
}

function updateOnlineBadges() {
  updateNetworkAndLagUi();
  if (navigator.onLine && firebaseConnected && isExamRunning) syncAllToServer();
}

function draftStorageKey() { return activeSession ? `spensa_cbt_v4_${activeSession.id}` : "spensa_cbt_v4"; }

function getQuestionOrigKey(displayIdx) {
  const q = examQuestions[displayIdx];
  const orig = q && typeof q.origIdx === "number" ? q.origIdx : displayIdx;
  return String(orig);
}

function isQuestionAnswered(displayIdx) {
  const q = examQuestions[displayIdx];
  const key = getQuestionOrigKey(displayIdx);
  const val = answers[key];
  if (!q || val === undefined || val === null) return false;
  if (q.tipe === "pg_kompleks") return Array.isArray(val) && val.length > 0;
  if (q.tipe === "uraian") return typeof val === "string" && val.trim().length > 0;
  return typeof val === "string" && val.trim().length > 0;
}

function countAnsweredTotal() {
  let c = 0;
  for (let i = 0; i < examQuestions.length; i++) {
    if (isQuestionAnswered(i)) c++;
  }
  return c;
}

function saveDraftLocally() {
  if (!activeSession || !participantId) return;
  localStorage.setItem(draftStorageKey(), JSON.stringify({
    sesiId: activeSession.id,
    participantId,
    participantClientKey,
    studentInfo,
    answers,
    flagged,
    currentIndex,
    examEndTime,
    violationCount,
    studentActivityLogs
  }));
}

async function syncAllToServer() {
  if (!navigator.onLine || !activeSession || !participantId) {
    updateNetworkAndLagUi();
    return;
  }
  const saveBadge = document.getElementById("qSaveState");
  const startTs = performance.now();

  clearTimeout(syncWatchdogTimer);
  syncWatchdogTimer = setTimeout(() => {
    isSyncStuck = true;
    if (saveBadge) {
      saveBadge.className = "badge badge-warning";
      saveBadge.textContent = "Jaringan ngelag... menyinkronkan";
    }
    updateNetworkAndLagUi();
  }, 2200);

  try {
    if (!isLocked) {
      await set(ref(db, `jawaban_siswa/${activeSession.id}/${participantId}`), answers);
    }
    await update(ref(db, `peserta_sesi/${activeSession.id}/${participantId}`), {
      clientKey: participantClientKey,
      terjawab: countAnsweredTotal(),
      pelanggaran: violationCount,
      status: isLocked ? "terkunci" : "mengerjakan",
      terakhirAktif: Date.now(),
      aktivitasTerakhir: studentActivityLogs[0]?.aksi || "Mengerjakan soal",
      logAktivitas: studentActivityLogs.slice(0, 80)
    });
    clearTimeout(syncWatchdogTimer);
    currentSyncLagMs = Math.round(performance.now() - startTs);
    isSyncStuck = false;
    if (saveBadge) {
      if (currentSyncLagMs > 1800) {
        saveBadge.className = "badge badge-warning";
        saveBadge.textContent = `Tersimpan (Sinyal lambat ${currentSyncLagMs}ms)`;
      } else {
        saveBadge.className = "badge badge-success";
        saveBadge.textContent = "Tersimpan di server";
      }
    }
    updateNetworkAndLagUi();
  } catch {
    clearTimeout(syncWatchdogTimer);
    isSyncStuck = true;
    if (saveBadge) {
      saveBadge.className = "badge badge-warning";
      saveBadge.textContent = "Tersimpan di perangkat (Offline/Lag)";
    }
    updateNetworkAndLagUi();
  }
}

function renderCurrentQuestion() {
  const total = examQuestions.length;
  const q = examQuestions[currentIndex];
  if (!q) return;

  const origKey = getQuestionOrigKey(currentIndex);
  const tipe = q.tipe || "pg";
  const shuffleNote = activeSession?.acakSoal ? " · Soal Diacak" : "";
  document.getElementById("qNumberHeading").textContent = `Soal No. ${currentIndex + 1} dari ${total}${shuffleNote}`;

  const typeBadge = document.getElementById("qTypeBadge");
  const instrEl = document.getElementById("qTypeInstruction");

  if (tipe === "pg_kompleks") {
    typeBadge.className = "badge badge-sky";
    typeBadge.textContent = "Pilihan Ganda Kompleks";
    instrEl.textContent = "Petunjuk: Anda dapat memilih LEBIH DARI SATU jawaban yang benar pada soal ini.";
    instrEl.classList.remove("hidden");
  } else if (tipe === "uraian") {
    typeBadge.className = "badge badge-warning";
    typeBadge.textContent = `Soal Uraian (Bobot ${q.bobot || 5} poin)`;
    instrEl.textContent = "Petunjuk: Ketik jawaban uraian Anda secara jelas dan lengkap pada kotak di bawah.";
    instrEl.classList.remove("hidden");
  } else {
    typeBadge.className = "badge badge-brand";
    typeBadge.textContent = "Pilihan Ganda";
    instrEl.classList.add("hidden");
  }

  const wacanaBox = document.getElementById("qWacanaBox");
  if (q.wacana && String(q.wacana).trim()) {
    wacanaBox.innerHTML = `<span class="cbt-wacana-label">Teks Bacaan / Wacana</span>${esc(q.wacana)}`;
    wacanaBox.classList.remove("hidden");
  } else {
    wacanaBox.innerHTML = "";
    wacanaBox.classList.add("hidden");
  }

  const mediaBox = document.getElementById("qMediaBox");
  if (safeImgSrc(q.gambar)) {
    mediaBox.innerHTML = `<img src="${safeImgSrc(q.gambar)}" alt="Gambar Soal ${currentIndex + 1}" class="cbt-q-image" id="qActiveImg" /><div class="cbt-img-hint">Klik gambar untuk memperbesar</div>`;
    mediaBox.classList.remove("hidden");
    document.getElementById("qActiveImg").onclick = () => {
      document.getElementById("imgLightboxEl").src = safeImgSrc(q.gambar);
      document.getElementById("imgLightbox").classList.remove("hidden");
    };
  } else {
    mediaBox.innerHTML = "";
    mediaBox.classList.add("hidden");
  }

  document.getElementById("qTextDisplay").textContent = q.pertanyaan || "";

  const answerArea = document.getElementById("qAnswerArea");
  const curAns = answers[origKey];

  if (tipe === "uraian") {
    const valStr = typeof curAns === "string" ? curAns : "";
    answerArea.innerHTML = `
      <textarea id="essayInputBox" class="cbt-essay-textarea" placeholder="Ketik jawaban uraian Anda di sini...">${esc(valStr)}</textarea>
      <div style="display:flex;justify-content:space-between;margin-top:6px;font-size:12px;color:var(--text-muted);">
        <span>Jawaban tersimpan otomatis saat Anda mengetik</span>
        <span id="essayCharCount">${valStr.length} karakter</span>
      </div>
    `;
    const areaEl = document.getElementById("essayInputBox");
    areaEl.addEventListener("input", () => {
      const txt = areaEl.value;
      if (txt.trim()) answers[origKey] = txt;
      else delete answers[origKey];
      document.getElementById("essayCharCount").textContent = `${txt.length} karakter`;
      saveDraftLocally();
      renderNumberGridOnly();
      clearTimeout(essaySyncTimer);
      essaySyncTimer = setTimeout(() => syncAllToServer(), 700);
    });
  } else if (tipe === "pg_kompleks") {
    const chosenArr = Array.isArray(curAns) ? curAns : [];
    const letters = ["A", "B", "C", "D"];
    if (q.opsi?.E && String(q.opsi.E).trim()) letters.push("E");

    answerArea.innerHTML = `
      <div class="cbt-options-list">
        ${letters.map((ltr) => {
          const selected = chosenArr.includes(ltr);
          return `
            <button type="button" class="cbt-option-btn ${selected ? "is-selected" : ""}" data-multi-opt="${ltr}">
              <span class="cbt-option-checkbox">✓</span>
              <span class="cbt-option-letter">${ltr}</span>
              <span style="flex:1;padding-top:3px;">${esc(q.opsi?.[ltr] || "")}</span>
            </button>
          `;
        }).join("")}
      </div>
    `;

    answerArea.querySelectorAll("[data-multi-opt]").forEach((btn) => {
      btn.onclick = () => {
        const ltr = btn.getAttribute("data-multi-opt");
        const cur = Array.isArray(answers[origKey]) ? [...answers[origKey]] : [];
        const pos = cur.indexOf(ltr);
        if (pos >= 0) cur.splice(pos, 1);
        else cur.push(ltr);
        cur.sort();
        if (cur.length) answers[origKey] = cur;
        else delete answers[origKey];
        saveDraftLocally();
        renderCurrentQuestion();
        syncAllToServer();
      };
    });
  } else {
    const letters = ["A", "B", "C", "D"];
    if (q.opsi?.E && String(q.opsi.E).trim()) letters.push("E");

    answerArea.innerHTML = `
      <div class="cbt-options-list">
        ${letters.map((ltr) => {
          const selected = curAns === ltr;
          return `
            <button type="button" class="cbt-option-btn ${selected ? "is-selected" : ""}" data-single-opt="${ltr}">
              <span class="cbt-option-letter">${ltr}</span>
              <span style="flex:1;padding-top:3px;">${esc(q.opsi?.[ltr] || "")}</span>
            </button>
          `;
        }).join("")}
      </div>
    `;

    answerArea.querySelectorAll("[data-single-opt]").forEach((btn) => {
      btn.onclick = () => {
        answers[origKey] = btn.getAttribute("data-single-opt");
        saveDraftLocally();
        renderCurrentQuestion();
        syncAllToServer();
      };
    });
  }

  const flagBtn = document.getElementById("btnFlagQ");
  const isFlagged = Boolean(flagged[origKey]);
  flagBtn.textContent = isFlagged ? "Hapus Ragu-ragu" : "Tandai Ragu-ragu";
  flagBtn.className = isFlagged ? "btn btn-warning" : "btn btn-secondary";

  document.getElementById("btnPrevQ").disabled = currentIndex === 0;
  const nextBtn = document.getElementById("btnNextQ");
  nextBtn.textContent = currentIndex === total - 1 ? "Selesai & Cek →" : "Lanjut →";

  renderNumberGridOnly();
}

function renderNumberGridOnly() {
  const total = examQuestions.length;
  const answeredCount = countAnsweredTotal();
  document.getElementById("navProgressBadge").textContent = `${answeredCount} / ${total} terjawab`;

  const grid = document.getElementById("cbtNumberGrid");
  grid.innerHTML = examQuestions.map((_, idx) => {
    const origKey = getQuestionOrigKey(idx);
    const classes = ["cbt-num-btn"];
    if (isQuestionAnswered(idx)) classes.push("is-answered");
    if (flagged[origKey]) classes.push("is-flagged");
    if (idx === currentIndex) classes.push("is-current");
    return `<button type="button" class="${classes.join(" ")}" data-jump-idx="${idx}">${idx + 1}</button>`;
  }).join("");

  grid.querySelectorAll("[data-jump-idx]").forEach((btn) => {
    btn.onclick = () => {
      currentIndex = Number(btn.getAttribute("data-jump-idx"));
      saveDraftLocally();
      renderCurrentQuestion();
      closeMobileNav();
    };
  });
}

function closeMobileNav() {
  document.getElementById("cbtNavPane")?.classList.remove("is-open");
  document.getElementById("cbtNavBackdrop")?.classList.add("hidden");
}


function isViolationEnabled() {
  if (!activeSession) return true;
  if (activeSession.aktifkanPelanggaran === false) return false;
  if (Number(activeSession.maxPelanggaran) === 0) return false;
  return true;
}

async function verifyTeacherExitToken(rawInput) {
  if (Date.now() < proctorLockUntil) {
    const sec = Math.ceil((proctorLockUntil - Date.now()) / 1000);
    return { ok: false, error: `Terlalu banyak percobaan token salah. Tunggu ${sec} detik.` };
  }
  const cleanCode = String(rawInput || "").trim().replace(/\s+/g, "").toUpperCase();
  if (!cleanCode) {
    return { ok: false, error: "Masukkan Token Keluar Guru terlebih dahulu." };
  }
  const expectedHash = String(activeSession?.kodePengawasHash || "");
  const salt = String(activeSession?.kodePengawasSalt || "");
  if (!expectedHash || !salt) {
    return { ok: false, error: "Jadwal ujian ini belum memiliki Token Keluar Guru. Minta guru mengatur token di menu Edit Jadwal." };
  }
  const computed = await sha256Hex(`${salt}:${cleanCode}`);
  if (computed === expectedHash) {
    proctorFailCount = 0;
    return { ok: true };
  }
  proctorFailCount += 1;
  if (proctorFailCount >= 5) {
    proctorLockUntil = Date.now() + 30000;
    proctorFailCount = 0;
  }
  return { ok: false, error: "Token Keluar Guru tidak sesuai." };
}

async function performControlledExit({ logTitle, logDetail, keepLockedStatus = false, webNotice = "" }) {
  pushStudentLog(keepLockedStatus ? "danger" : "warn", logTitle, logDetail, false);
  if (activeSession && participantId && navigator.onLine) {
    try {
      if (!keepLockedStatus && !isLocked) {
        await set(ref(db, `jawaban_siswa/${activeSession.id}/${participantId}`), answers);
      }
      await update(ref(db, `peserta_sesi/${activeSession.id}/${participantId}`), {
        clientKey: participantClientKey,
        terjawab: countAnsweredTotal(),
        pelanggaran: violationCount,
        status: keepLockedStatus || isLocked ? "terkunci" : "mengerjakan",
        terakhirAktif: Date.now(),
        aktivitasTerakhir: logTitle,
        logAktivitas: studentActivityLogs.slice(0, 80)
      });
    } catch {}
  }

  isExamRunning = false;
  clearInterval(timerInterval);
  clearTimeout(essaySyncTimer);
  clearTimeout(blurGraceTimer);
  if (unsubParticipant) { unsubParticipant(); unsubParticipant = null; }
  if (unsubSession) { unsubSession(); unsubSession = null; }
  if (unsubSession) { unsubSession(); unsubSession = null; }

  setNativeExamLock(false);
  document.exitFullscreen?.().catch(() => {});

  if (isNativeDesktopOrAndroid()) {
    requestNativeAppExit();
    return;
  }

  // Fallback untuk browser web biasa: kembali ke layar lobby dengan pesan jelas
  document.getElementById("modalForceExit")?.classList.add("hidden");
  document.getElementById("modalConfirmSubmit")?.classList.add("hidden");
  document.getElementById("webFullscreenOverlay")?.classList.add("hidden");
  document.getElementById("androidPinBanner")?.classList.add("hidden");
  setLockScreen(false);
  document.getElementById("examWorkspace").classList.add("hidden");
  document.getElementById("studentLobby").classList.remove("hidden");
  showLobbyStep("stepToken");
  if (webNotice) showStudentAlert("warning", webNotice);
}

function updateViolationUi() {
  const el = document.getElementById("examViolationBadge");
  if (!el) return;
  if (!isViolationEnabled()) {
    el.textContent = "Tanpa Pelanggaran";
    el.className = "badge badge-neutral";
    return;
  }
  const maxP = Number(activeSession?.maxPelanggaran) || 3;
  el.textContent = `Pelanggaran: ${violationCount}/${maxP}`;
  el.className = violationCount === 0 ? "badge badge-success" : (violationCount >= maxP ? "badge badge-danger" : "badge badge-warning");
}

function setLockScreen(locked, reason = "") {
  isLocked = locked;
  document.getElementById("examLockOverlay").classList.toggle("hidden", !locked);
  if (reason) document.getElementById("lockReasonText").textContent = reason;
}

async function registerViolation(reason, aksiTitle = "Pelanggaran Layar Ujian") {
  if (!isExamRunning) return;
  if (!isViolationEnabled()) return;
  const now = Date.now();
  if (now - lastViolationTs < 2000) return;
  lastViolationTs = now;

  if (isLocked) {
    // Tetap catat percobaan keluar ke log pengawas meskipun layar sudah terkunci
    pushStudentLog("danger", aksiTitle, `${reason} (saat layar sedang terkunci)`, true);
    return;
  }

  violationCount += 1;
  const maxP = activeSession?.maxPelanggaran || 3;
  updateViolationUi();
  pushStudentLog("danger", aksiTitle, `${reason} (Pelanggaran ke-${violationCount} dari ${maxP})`, false);

  if (violationCount >= maxP) {
    setLockScreen(true, `Pelanggaran mencapai batas (${violationCount}/${maxP}): ${reason}.`);
    pushStudentLog("danger", "Layar Terkunci Otomatis", `Batas pelanggaran tercapai (${violationCount}/${maxP}). Menunggu pengawas membuka kunci.`, false);
  }
  saveDraftLocally();
  await syncAllToServer();
}

// Callback yang dipanggil langsung oleh aplikasi PC (.exe) & Android (.apk) saat siswa mencoba keluar!
window.__spensaNativeAttempt = (reasonText) => {
  if (!isExamRunning) return;
  registerViolation(reasonText || "Mencoba menutup atau keluar dari aplikasi ujian", "Mencoba Keluar Aplikasi");
};

function startTimer() {
  clearInterval(timerInterval);
  const timerEl = document.getElementById("examTimer");
  const tick = () => {
    const rem = Math.max(0, examEndTime - Date.now());
    const secTotal = Math.floor(rem / 1000);
    const min = Math.floor(secTotal / 60);
    const sec = secTotal % 60;
    timerEl.textContent = `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
    timerEl.classList.toggle("is-low", secTotal <= 300);
    if (rem <= 0) { clearInterval(timerInterval); finalizeExamSubmission(true); }
  };
  tick();
  timerInterval = setInterval(tick, 1000);
}

function openSubmitConfirmModal() {
  const total = examQuestions.length;
  const answered = countAnsweredTotal();
  const flaggedCount = Object.keys(flagged).filter((k) => Boolean(flagged[k])).length;
  const emptyCount = total - answered;

  document.getElementById("submitSummaryStats").innerHTML = `
    <div class="account-summary-row"><span>Total Soal</span><strong>${total} soal</strong></div>
    <div class="account-summary-row"><span>Sudah Dijawab</span><strong style="color:var(--ok-text);">${answered} soal</strong></div>
    <div class="account-summary-row"><span>Ditandai Ragu-ragu</span><strong style="color:var(--warn-text);">${flaggedCount} soal</strong></div>
    <div class="account-summary-row"><span>Belum Dijawab</span><strong style="color:${emptyCount > 0 ? "var(--danger-text)" : "var(--text-primary)"};">${emptyCount} soal</strong></div>
  `;
  document.getElementById("submitOfflineWarn").classList.toggle("hidden", navigator.onLine && firebaseConnected);
  document.getElementById("modalConfirmSubmit").classList.remove("hidden");
}

async function finalizeExamSubmission(autoByTime = false) {
  const btn = document.getElementById("btnConfirmSubmit");
  if (btn) { btn.disabled = true; btn.querySelector(".spinner")?.classList.remove("hidden"); }

  const answered = countAnsweredTotal();
  pushStudentLog(
    "ok",
    autoByTime ? "Waktu Habis (Otomatis Kumpul)" : "Mengumpulkan Ujian",
    `Selesai mengerjakan dengan ${answered} dari ${examQuestions.length} soal terjawab.`,
    false
  );

  if (activeSession && participantId) {
    try {
      await set(ref(db, `jawaban_siswa/${activeSession.id}/${participantId}`), answers);
      await update(ref(db, `peserta_sesi/${activeSession.id}/${participantId}`), {
        clientKey: participantClientKey,
        terjawab: answered,
        status: "selesai",
        selesaiPada: Date.now(),
        terakhirAktif: Date.now(),
        aktivitasTerakhir: "Selesai mengumpulkan ujian",
        logAktivitas: studentActivityLogs.slice(0, 80)
      });
    } catch {
      if (!autoByTime) {
        if (btn) { btn.disabled = false; btn.querySelector(".spinner")?.classList.add("hidden"); }
        alert("Koneksi sedang ngelag atau terputus. Pastikan internet tersambung lalu klik Kumpulkan lagi.");
        return;
      }
    }
  }

  isExamRunning = false;
  // Buka kunci aplikasi .exe & .apk karena ujian sudah selesai dikumpulkan!
  setNativeExamLock(false);

  clearInterval(timerInterval);
  clearTimeout(essaySyncTimer);
  clearTimeout(blurGraceTimer);
  if (unsubParticipant) { unsubParticipant(); unsubParticipant = null; }
  if (unsubSession) { unsubSession(); unsubSession = null; }
  localStorage.removeItem(draftStorageKey());
  document.exitFullscreen?.().catch(() => {});

  document.getElementById("modalConfirmSubmit").classList.add("hidden");
  document.getElementById("webFullscreenOverlay")?.classList.add("hidden");
  document.getElementById("androidPinBanner")?.classList.add("hidden");
  setLockScreen(false);
  document.getElementById("examWorkspace").classList.add("hidden");
  document.getElementById("studentLobby").classList.remove("hidden");

  document.getElementById("doneSummaryText").textContent = autoByTime
    ? "Waktu habis. Jawaban sudah dikirim ke server."
    : "Seluruh jawaban Anda sudah terkirim ke server.";
  document.getElementById("doneStatsBox").innerHTML = `
    <div class="account-summary-row"><span>Peserta</span><strong>${esc(studentInfo.nama)} (${esc(studentInfo.kelas)} · Absen ${esc(studentInfo.absen)})</strong></div>
    <div class="account-summary-row"><span>Ujian</span><strong>${esc(activeSession?.judul || "-")}</strong></div>
    <div class="account-summary-row"><span>Soal Terjawab</span><strong>${answered} / ${examQuestions.length}</strong></div>
  `;
  showLobbyStep("stepDone");
  if (btn) { btn.disabled = false; btn.querySelector(".spinner")?.classList.add("hidden"); }
}

function applyParticipantServerState(d) {
  if (!d) return;
  const wasLocked = isLocked;
  if (typeof d.pelanggaran === "number") {
    violationCount = d.pelanggaran;
    updateViolationUi();
  }
  if (Array.isArray(d.logAktivitas) && d.logAktivitas.length > studentActivityLogs.length) {
    studentActivityLogs = d.logAktivitas.slice(0, 80);
  }
  const exitWrap = document.getElementById("proctorExitWrap");
  const lockFb = document.getElementById("lockStatusFeedback");

  if (d.izinkanKeluar === true) {
    isExamRunning = false;
    clearTimeout(blurGraceTimer);
    setNativeExamLock(false);
    setLockScreen(true, "Pengawas telah memberikan izin keluar aplikasi untuk perangkat ini.");
    if (exitWrap) exitWrap.classList.remove("hidden");
    saveDraftLocally();
    return;
  }

  if (exitWrap) exitWrap.classList.add("hidden");

  if (d.status === "terkunci") {
    isExamRunning = true;
    setNativeExamLock(true);
    setLockScreen(true, "Layar ujian dikunci karena batas pelanggaran atau dikunci oleh pengawas.");
    saveDraftLocally();
  } else if (d.status === "mengerjakan") {
    isExamRunning = true;
    setNativeExamLock(true);
    setLockScreen(false);
    if (lockFb) lockFb.classList.add("hidden");
    saveDraftLocally();
    if (wasLocked) {
      // Beri jeda 3 detik agar transisi fokus tidak memicu pelanggaran baru
      lastViolationTs = Date.now() + 1000;
      showExamUnlockToast("Kunci layar telah dibuka oleh pengawas. Silakan lanjutkan ujian.");
    }
  }
}

function enterExamWorkspace() {
  isExamRunning = true;
  // KUNCI PENUH BARU DIAKTIFKAN TEPAT SAAT MASUK LAYAR SOAL UJIAN!
  setNativeExamLock(true);

  examQuestions = buildOrderedQuestionsForStudent(
    rawSessionQuestions,
    Boolean(activeSession?.acakSoal),
    `${activeSession?.id || ""}_${participantId}`
  );

  document.getElementById("studentLobby").classList.add("hidden");
  document.getElementById("examWorkspace").classList.remove("hidden");
  document.getElementById("examTitleBar").textContent = `${activeSession.judul}`;
  document.getElementById("examStudentBar").textContent = `${studentInfo.nama} · Kelas ${studentInfo.kelas} · Absen ${studentInfo.absen}`;

  updateViolationUi();
  updateNetworkAndLagUi();
  renderCurrentQuestion();
  startTimer();

  if (isLocked) {
    setLockScreen(true, "Layar ujian Anda sedang terkunci. Minta pengawas membuka kunci melalui Dashboard Guru.");
  } else {
    setLockScreen(false);
  }

  if (unsubParticipant) unsubParticipant();
  unsubParticipant = onValue(ref(db, `peserta_sesi/${activeSession.id}/${participantId}`), (snap) => {
    if (!snap.exists()) return;
    applyParticipantServerState(snap.val());
  });

  if (unsubSession) unsubSession();
  unsubSession = onValue(ref(db, `sesi_ujian/${activeSession.id}`), (snap) => {
    if (!snap.exists()) return;
    const latestSesi = snap.val();
    activeSession = { ...activeSession, ...latestSesi, id: activeSession.id };
    updateViolationUi();
  });

  if (!isNativeDesktopOrAndroid()) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  }
}

document.addEventListener("DOMContentLoaded", () => {
  // Muat font web secara non-blocking agar startup tidak pernah tertahan jaringan lambat
  if (navigator.onLine) {
    const fontLink = document.createElement("link");
    fontLink.rel = "stylesheet";
    fontLink.href = "https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap";
    document.head.appendChild(fontLink);
  }

  // Pastikan saat pertama kali buka aplikasi (di menu Registrasi/Token), aplikasi BEBAS KELUAR
  setNativeExamLock(false);
  showLobbyStep("stepIdentity");

  ["lobbyLogoImg", "examTopbarLogo"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("error", () => { el.style.display = "none"; });
  });

  try {
    onValue(ref(db, ".info/connected"), (snap) => {
      firebaseConnected = Boolean(snap.val());
      updateNetworkAndLagUi();
      if (firebaseConnected && isExamRunning) {
        syncAllToServer();
      }
    });
  } catch {}

  updateOnlineBadges();
  window.addEventListener("online", updateOnlineBadges);
  window.addEventListener("offline", updateOnlineBadges);

  setInterval(() => {
    if (isExamRunning) updateNetworkAndLagUi();
  }, 12000);

  // Pantau keluar fullscreen di browser web (tidak perlu di native .exe/.apk karena host sudah fullscreen)
  document.addEventListener("fullscreenchange", () => {
    if (!isExamRunning || isNativeDesktopOrAndroid() || !isViolationEnabled()) return;
    if (!document.fullscreenElement) {
      document.getElementById("webFullscreenOverlay")?.classList.remove("hidden");
      registerViolation("Keluar dari mode layar penuh (Fullscreen) browser", "Keluar Layar Penuh");
    } else {
      document.getElementById("webFullscreenOverlay")?.classList.add("hidden");
    }
  });

  const reenterFsBtn = document.getElementById("btnReenterFullscreen");
  if (reenterFsBtn) {
    reenterFsBtn.onclick = async () => {
      try {
        await document.documentElement.requestFullscreen?.();
      } catch {}
      document.getElementById("webFullscreenOverlay")?.classList.add("hidden");
    };
  }

  const reqPinBtn = document.getElementById("btnRequestAndroidPin");
  if (reqPinBtn) {
    reqPinBtn.onclick = () => {
      try {
        if (window.SpensaAndroid && typeof window.SpensaAndroid.requestPinAgain === "function") {
          window.SpensaAndroid.requestPinAgain();
        }
      } catch {}
    };
  }

  // Tombol "Periksa Status Buka Kunci" manual di layar terkunci
  const refreshLockBtn = document.getElementById("btnRefreshLockStatus");
  if (refreshLockBtn) {
    refreshLockBtn.onclick = async () => {
      const fb = document.getElementById("lockStatusFeedback");
      if (!activeSession || !participantId) return;
      refreshLockBtn.disabled = true;
      refreshLockBtn.textContent = "Memeriksa status ke server...";
      try {
        const snap = await get(ref(db, `peserta_sesi/${activeSession.id}/${participantId}`));
        if (snap.exists()) {
          const d = snap.val();
          applyParticipantServerState(d);
          if (d.status === "terkunci" && d.izinkanKeluar !== true && fb) {
            fb.className = "alert alert-warning";
            fb.textContent = "Status masih terkunci di server. Minta pengawas klik 'Buka Kunci' pada nama Anda di Dashboard Guru, lalu coba lagi.";
            fb.classList.remove("hidden");
          }
        }
      } catch {
        if (fb) {
          fb.className = "alert alert-error";
          fb.textContent = "Gagal menghubungi server. Periksa koneksi internet perangkat.";
          fb.classList.remove("hidden");
        }
      } finally {
        refreshLockBtn.disabled = false;
        refreshLockBtn.textContent = "Periksa Status Buka Kunci";
      }
    };
  }

  // Tombol Keluar Aplikasi langsung saat siswa sudah terkena kunci pelanggaran (PC & HP)
  const violExitBtn = document.getElementById("btnViolationExitApp");
  if (violExitBtn) {
    violExitBtn.onclick = async () => {
      violExitBtn.disabled = true;
      violExitBtn.textContent = "Menutup aplikasi...";
      await performControlledExit({
        logTitle: "Keluar Aplikasi (Saat Terkunci)",
        logDetail: "Siswa memilih keluar aplikasi dari layar kunci pelanggaran. Status tetap terkunci di server hingga guru menekan Buka Kunci.",
        keepLockedStatus: true,
        webNotice: "Anda telah keluar dari layar ujian. Status Anda masih terkunci di server hingga pengawas menekan Buka Kunci."
      });
      violExitBtn.disabled = false;
      violExitBtn.textContent = "Keluar Aplikasi";
    };
  }

  // Modal Keluar Paksa dengan Token Keluar Guru (dapat dipicu kapan saja selama ujian berjalan)
  const forceExitModal = document.getElementById("modalForceExit");
  const openForceExitBtn = document.getElementById("btnOpenForceExitModal");
  const closeForceExitBtn = document.getElementById("btnCloseForceExitModal");
  const cancelForceExitBtn = document.getElementById("btnCancelForceExit");
  const formForceExit = document.getElementById("formForceExit");

  if (openForceExitBtn && forceExitModal) {
    openForceExitBtn.onclick = () => {
      document.getElementById("forceExitErr")?.classList.add("hidden");
      const inp = document.getElementById("inputForceExitCode");
      if (inp) inp.value = "";
      forceExitModal.classList.remove("hidden");
      setTimeout(() => inp?.focus(), 60);
    };
  }
  const hideForceExitModal = () => forceExitModal?.classList.add("hidden");
  if (closeForceExitBtn) closeForceExitBtn.onclick = hideForceExitModal;
  if (cancelForceExitBtn) cancelForceExitBtn.onclick = hideForceExitModal;

  if (formForceExit) {
    formForceExit.addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = document.getElementById("forceExitErr");
      const inp = document.getElementById("inputForceExitCode");
      const btn = document.getElementById("btnConfirmForceExit");
      if (!errEl || !inp) return;
      errEl.classList.add("hidden");

      const check = await verifyTeacherExitToken(inp.value);
      if (!check.ok) {
        errEl.textContent = check.error;
        errEl.classList.remove("hidden");
        return;
      }

      if (btn) { btn.disabled = true; btn.querySelector(".spinner")?.classList.remove("hidden"); }
      inp.value = "";
      await performControlledExit({
        logTitle: "Keluar Paksa (Token Guru)",
        logDetail: "Keluar paksa dari sesi ujian setelah verifikasi Token Keluar Guru berhasil.",
        keepLockedStatus: isLocked,
        webNotice: "Berhasil keluar paksa menggunakan Token Keluar Guru. Jawaban Anda tetap tersimpan."
      });
      if (btn) { btn.disabled = false; btn.querySelector(".spinner")?.classList.add("hidden"); }
    });
  }

  // Form verifikasi Token Keluar Guru di dalam layar kunci pelanggaran
  const toggleProctorBtn = document.getElementById("btnToggleProctorCode");
  const proctorForm = document.getElementById("proctorCodeForm");
  if (toggleProctorBtn && proctorForm) {
    toggleProctorBtn.onclick = () => {
      proctorForm.classList.toggle("hidden");
      if (!proctorForm.classList.contains("hidden")) {
        document.getElementById("inputProctorCode")?.focus();
      }
    };

    proctorForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = document.getElementById("proctorCodeErr");
      const inp = document.getElementById("inputProctorCode");
      if (!errEl || !inp) return;
      errEl.classList.add("hidden");

      const check = await verifyTeacherExitToken(inp.value);
      if (!check.ok) {
        errEl.textContent = check.error;
        errEl.classList.remove("hidden");
        return;
      }

      inp.value = "";
      proctorForm.classList.add("hidden");
      await performControlledExit({
        logTitle: "Keluar Paksa (Token Guru)",
        logDetail: "Keluar dari layar terkunci menggunakan Token Keluar Guru.",
        keepLockedStatus: true,
        webNotice: "Token Keluar Guru terverifikasi. Anda telah keluar dari layar ujian."
      });
    });
  }

  document.addEventListener("visibilitychange", () => {
    clearTimeout(blurGraceTimer);
    if (document.hidden && isExamRunning) {
      registerViolation("Siswa meninggalkan layar ujian (berpindah tab / meminimalkan jendela)", "Meninggalkan Layar Ujian");
    }
  });
  window.addEventListener("blur", () => {
    if (!isExamRunning) return;
    clearTimeout(blurGraceTimer);
    blurGraceTimer = setTimeout(() => {
      if (isExamRunning && document.visibilityState === "visible" && !document.hasFocus()) {
        registerViolation("Fokus berpindah keluar dari aplikasi ujian", "Berpindah Aplikasi / Fokus");
      }
    }, 1500);
  });
  window.addEventListener("focus", () => {
    clearTimeout(blurGraceTimer);
  });
  window.addEventListener("contextmenu", (e) => {
    if (isExamRunning) e.preventDefault();
  });
  ["copy", "cut"].forEach((evName) => {
    document.addEventListener(evName, (e) => {
      if (isExamRunning) e.preventDefault();
    });
  });
  document.addEventListener("keydown", (e) => {
    if (!isExamRunning) return;
    const key = (e.key || "").toLowerCase();
    if (/^f([1-9]|1[0-2])$/.test(key) || key === "escape" || (e.altKey && (key === "f4" || key === "tab"))) {
      e.preventDefault();
      e.stopPropagation();
      registerViolation(`Menekan tombol pintasan terlarang (${e.altKey ? "Alt+" : ""}${e.key})`, "Mencoba Keluar / Pintasan");
      return;
    }
    if ((e.ctrlKey || e.metaKey) && ["v", "u", "s", "p", "r", "i", "j", "w", "n", "t", "c", "x"].includes(key)) {
      e.preventDefault();
      e.stopPropagation();
      if (["w", "n", "t", "r"].includes(key)) {
        registerViolation(`Menekan tombol pintasan Ctrl+${key.toUpperCase()}`, "Mencoba Keluar / Refresh");
      }
    }
  });

  document.getElementById("btnPrevQ").onclick = () => {
    if (currentIndex > 0) { currentIndex--; saveDraftLocally(); renderCurrentQuestion(); }
  };
  document.getElementById("btnNextQ").onclick = () => {
    if (currentIndex < examQuestions.length - 1) { currentIndex++; saveDraftLocally(); renderCurrentQuestion(); }
    else openSubmitConfirmModal();
  };
  document.getElementById("btnFlagQ").onclick = () => {
    const origKey = getQuestionOrigKey(currentIndex);
    if (flagged[origKey]) delete flagged[origKey];
    else flagged[origKey] = true;
    saveDraftLocally();
    renderCurrentQuestion();
  };

  document.getElementById("btnOpenSubmitModal").onclick = openSubmitConfirmModal;
  document.getElementById("btnCloseSubmitModal").onclick = () => document.getElementById("modalConfirmSubmit").classList.add("hidden");
  document.getElementById("btnCancelSubmit").onclick = () => document.getElementById("modalConfirmSubmit").classList.add("hidden");
  document.getElementById("btnConfirmSubmit").onclick = () => finalizeExamSubmission(false);

  document.getElementById("btnToggleMobileNav").onclick = () => {
    document.getElementById("cbtNavPane").classList.toggle("is-open");
    document.getElementById("cbtNavBackdrop").classList.toggle("hidden");
  };
  document.getElementById("cbtNavBackdrop").onclick = closeMobileNav;
  document.getElementById("imgLightbox").onclick = () => document.getElementById("imgLightbox").classList.add("hidden");

  // Tombol keluar di lobby atas (bebas diklik sebelum masuk ujian)
  const lobbyExitBtn = document.getElementById("btnLobbyExit");
  if (lobbyExitBtn) {
    lobbyExitBtn.onclick = () => requestNativeAppExit();
  }

  // LANGKAH 1: SUBMIT REGISTRASI DATA DIRI -> LANJUT KE LANGKAH 2 (TOKEN)
  document.getElementById("formIdentity").addEventListener("submit", (e) => {
    e.preventDefault();
    hideStudentAlert();
    const nama = document.getElementById("stuNama").value.trim();
    const kelas = document.getElementById("stuKelas").value.trim().toUpperCase();
    const absen = Number(document.getElementById("stuAbsen").value);

    if (!nama || nama.length < 3) {
      showStudentAlert("error", "Masukkan Nama Lengkap Anda terlebih dahulu (minimal 3 huruf).");
      return;
    }
    if (!kelas) {
      showStudentAlert("error", "Masukkan Kelas Anda (contoh: 9A11).");
      return;
    }
    if (!absen || absen < 1 || absen > 60) {
      showStudentAlert("error", "Masukkan Nomor Absen yang valid (1 - 60).");
      return;
    }

    studentInfo = { nama, kelas, absen };
    document.getElementById("identityChipName").textContent = nama;
    document.getElementById("identityChipMeta").textContent = `Kelas ${kelas} · No. Absen ${absen}`;
    showLobbyStep("stepToken");
    setTimeout(() => document.getElementById("inputToken")?.focus(), 80);
  });

  document.getElementById("btnBackToIdentity").onclick = () => {
    hideStudentAlert();
    showLobbyStep("stepIdentity");
  };

  // LANGKAH 2: SUBMIT TOKEN -> VALIDASI & LANGSUNG MASUK LAYAR SOAL UJIAN (TERKUNCI!)
  document.getElementById("formToken").addEventListener("submit", async (e) => {
    e.preventDefault();
    hideStudentAlert();
    if (!studentInfo.nama || !studentInfo.kelas || !studentInfo.absen) {
      showLobbyStep("stepIdentity");
      showStudentAlert("error", "Lengkapi data diri Anda terlebih dahulu.");
      return;
    }
    if (Date.now() < tokenLockUntil) {
      const s = Math.ceil((tokenLockUntil - Date.now()) / 1000);
      showStudentAlert("error", `Terlalu banyak percobaan token salah. Tunggu ${s} detik.`);
      return;
    }
    const tok = document.getElementById("inputToken").value.trim().toUpperCase();
    if (!tok) { showStudentAlert("error", "Masukkan token ujian terlebih dahulu."); return; }
    if (!navigator.onLine) { showStudentAlert("error", "Koneksi internet terputus. Periksa Wi-Fi atau data seluler Anda."); return; }

    const btn = document.getElementById("btnCheckToken");
    btn.disabled = true;
    btn.querySelector(".spinner").classList.remove("hidden");

    try {
      const found = await findSessionByToken(tok);
      if (!found) {
        failedTokenAttempts += 1;
        if (failedTokenAttempts >= 5) {
          tokenLockUntil = Date.now() + 30000;
          failedTokenAttempts = 0;
        }
        showStudentAlert("error", "Token tidak ditemukan. Periksa kembali token dari pengawas.");
        return;
      }
      failedTokenAttempts = 0;
      if (found.status !== "aktif") { showStudentAlert("warning", "Sesi ujian ini belum dibuka atau sudah diakhiri."); return; }
      if (found.hasJadwal !== false && found.tanggal && found.jamMulai) {
        const [yyyy, mm, dd] = String(found.tanggal).split("-");
        const [hh, mnt] = String(found.jamMulai).split(":");
        if (yyyy && hh) {
          const startTs = new Date(`${yyyy}-${mm}-${dd}T${String(hh).padStart(2, "0")}:${String(mnt || "00").padStart(2, "0")}:00`).getTime();
          const endTs = startTs + (Number(found.durasi || 60) * 60000);
          const endDate = new Date(endTs);
          const endClock = `${String(endDate.getHours()).padStart(2, "0")}:${String(endDate.getMinutes()).padStart(2, "0")}`;
          if (Date.now() < startTs) {
            showStudentAlert("warning", `Ujian belum dimulai. Jadwal mulai: ${found.tanggal} pukul ${found.jamMulai} (Selesai pukul ${endClock}).`);
            return;
          }
          if (Date.now() >= endTs) {
            showStudentAlert("error", `Waktu ujian untuk jadwal ini sudah berakhir pada pukul ${endClock}.`);
            return;
          }
        }
      }

      const soalSnap = await get(ref(db, `soal_sesi_publik/${found.id}`));
      if (!soalSnap.exists()) { showStudentAlert("error", "Soal untuk sesi ini belum tersedia di server."); return; }

      activeSession = found;
      rawSessionQuestions = Object.values(soalSnap.val());
      examQuestions = [...rawSessionQuestions];
      participantId = makeDeterministicPesertaId(studentInfo.kelas, studentInfo.absen, studentInfo.nama);

      const [existingPesertaSnap, existingAnsSnap] = await Promise.all([
        get(ref(db, `peserta_sesi/${activeSession.id}/${participantId}`)),
        get(ref(db, `jawaban_siswa/${activeSession.id}/${participantId}`))
      ]);

      const now = Date.now();
      const device = detectDevice();

      if (existingPesertaSnap.exists()) {
        const prevP = existingPesertaSnap.val() || {};
        if (prevP.status === "selesai") {
          showStudentAlert("warning", `Peserta ${studentInfo.nama} (${studentInfo.kelas}, Absen ${studentInfo.absen}) sudah mengumpulkan ujian ini.`);
          return;
        }
        participantClientKey = prevP.clientKey || generateClientKey();
        answers = existingAnsSnap.exists() ? (existingAnsSnap.val() || {}) : {};
        flagged = {};
        currentIndex = 0;
        violationCount = Number(prevP.pelanggaran) || 0;
        isLocked = prevP.status === "terkunci";
        studentActivityLogs = Array.isArray(prevP.logAktivitas) ? [...prevP.logAktivitas] : [];
        studentActivityLogs.unshift({
          waktu: now,
          tipe: "info",
          aksi: "Masuk Kembali (Melanjutkan Ujian)",
          detail: `Melanjutkan sesi ujian menggunakan ${device}.`
        });
        studentActivityLogs = studentActivityLogs.slice(0, 80);

        if (activeSession.hasJadwal !== false && activeSession.tanggal && activeSession.jamMulai) {
          const [yyyy, mm, dd] = String(activeSession.tanggal).split("-");
          const [hh, mnt] = String(activeSession.jamMulai).split(":");
          const startTs = new Date(`${yyyy}-${mm}-${dd}T${String(hh).padStart(2, "0")}:${String(mnt || "00").padStart(2, "0")}:00`).getTime();
          examEndTime = startTs + (Number(activeSession.durasi || 60) * 60000);
        } else {
          const baseStart = Number(prevP.masukPada) || now;
          examEndTime = baseStart + (Number(activeSession.durasi) || 60) * 60000;
          if (examEndTime <= now) examEndTime = now + 60000;
        }

        await update(ref(db, `peserta_sesi/${activeSession.id}/${participantId}`), {
          perangkat: device,
          terjawab: countAnsweredTotal(),
          terakhirAktif: now,
          izinkanKeluar: false,
          aktivitasTerakhir: "Melanjutkan ujian",
          logAktivitas: studentActivityLogs
        });
      } else {
        participantClientKey = generateClientKey();
        answers = {};
        flagged = {};
        currentIndex = 0;
        violationCount = 0;
        isLocked = false;
        studentActivityLogs = [{
          waktu: now,
          tipe: "ok",
          aksi: "Masuk & Mulai Ujian",
          detail: `Registrasi berhasil (${studentInfo.nama}, Kelas ${studentInfo.kelas}, Absen ${studentInfo.absen}) melalui ${device}.`
        }];

        if (activeSession.hasJadwal !== false && activeSession.tanggal && activeSession.jamMulai) {
          const [yyyy, mm, dd] = String(activeSession.tanggal).split("-");
          const [hh, mnt] = String(activeSession.jamMulai).split(":");
          const startTs = new Date(`${yyyy}-${mm}-${dd}T${String(hh).padStart(2, "0")}:${String(mnt || "00").padStart(2, "0")}:00`).getTime();
          examEndTime = startTs + (Number(activeSession.durasi || 60) * 60000);
        } else {
          examEndTime = now + (Number(activeSession.durasi) || 60) * 60000;
        }

        await set(ref(db, `peserta_sesi/${activeSession.id}/${participantId}`), {
          clientKey: participantClientKey,
          nama: studentInfo.nama,
          kelas: studentInfo.kelas,
          absen: studentInfo.absen,
          perangkat: device,
          terjawab: 0,
          totalSoal: rawSessionQuestions.length,
          pelanggaran: 0,
          status: "mengerjakan",
          masukPada: now,
          terakhirAktif: now,
          aktivitasTerakhir: "Masuk & Mulai Ujian",
          logAktivitas: studentActivityLogs
        });
      }

      saveDraftLocally();
      enterExamWorkspace();
    } catch {
      showStudentAlert("error", "Koneksi sedang lambat / ngelag. Periksa jaringan lalu coba lagi.");
    } finally {
      btn.disabled = false;
      btn.querySelector(".spinner").classList.add("hidden");
    }
  });

  const proctorExitBtn = document.getElementById("btnProctorExitApp");
  if (proctorExitBtn) {
    proctorExitBtn.onclick = () => {
      isExamRunning = false;
      requestNativeAppExit();
    };
  }

  const exitBtn = document.getElementById("btnExitApp");
  if (exitBtn) {
    exitBtn.onclick = () => requestNativeAppExit();
  }

  document.getElementById("btnNewToken").onclick = () => {
    setNativeExamLock(false);
    document.getElementById("formToken").reset();
    showLobbyStep("stepToken");
  };
});
