import {
  extensionNames,
  extensionTypes,
  extension_settings,
  enableExtension,
  disableExtension,
  getExtensionManifest,
  getContext,
} from "../../../extensions.js";
import { POPUP_TYPE, callGenericPopup } from "../../../popup.js";
import { saveSettingsDebounced } from "../../../../script.js";

const MODULE_NAME = "st_ext_manager";
const SELF_EXT_KEY = "third-party/st-extension-manager";

const DEFAULT_SETTINGS = {
  showInWandMenu: true,
  aiProfileId: "",
  // { [extName]: { summary: string, tag: string } }
  notes: {},
  // [{ name: string, disabled: string[] }]
  presets: [],
};

let pendingReload = false;
const metaCache = new Map();

function getSettings() {
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = structuredClone(DEFAULT_SETTINGS);
  }
  const s = extension_settings[MODULE_NAME];
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    if (s[k] === undefined) {
      s[k] = Array.isArray(v) ? [] : typeof v === "object" && v !== null ? {} : v;
    }
  }
  return s;
}

function saveSettings() {
  saveSettingsDebounced();
}

function getDisabledSet() {
  return new Set(extension_settings?.disabledExtensions || []);
}

/**
 * 깃허브 업데이트 체크 없이 로컬 실리태번 서버에서 확장 목록 + manifest + README 첫 문단만 초고속으로 로드
 */
async function fetchExtensionMeta(extName) {
  if (metaCache.has(extName)) return metaCache.get(extName);

  let manifest = null;
  try {
    manifest = await getExtensionManifest(extName);
  } catch {}

  if (!manifest) {
    try {
      const res = await fetch(`/scripts/extensions/${extName}/manifest.json`, { cache: "no-cache" });
      if (res.ok) manifest = await res.json();
    } catch {}
  }

  const folder = extName.replace(/^third-party\//, "");
  const displayName = manifest?.display_name || manifest?.name || folder;
  const version = manifest?.version || "";
  const homePage = manifest?.homePage || "";
  let rawDesc = manifest?.description || "";
  let readmeSnippet = "";

  // 설명이 없거나 짧으면 README.md 앞부분을 가볍게 읽어 요약 재료로 활용
  try {
    const r = await fetch(`/scripts/extensions/${extName}/README.md`, { cache: "no-cache" });
    if (r.ok) {
      const md = await r.text();
      readmeSnippet = md.slice(0, 1400);
      if (!rawDesc) {
        const lines = md
          .split(/\r?\n/)
          .map((l) => l.replace(/^#+\s*/, "").replace(/^>\s*/, "").replace(/[*_`]/g, "").trim())
          .filter((l) => l.length >= 6 && !/^!\[/.test(l) && !/^https?:\/\//.test(l));
        rawDesc = lines.slice(0, 2).join(" · ").slice(0, 140);
      }
    }
  } catch {}

  const info = {
    name: extName,
    folder,
    type: extensionTypes?.[extName] || (extName.startsWith("third-party/") ? "local" : "system"),
    displayName,
    version,
    homePage,
    rawDesc,
    readmeSnippet,
  };
  metaCache.set(extName, info);
  return info;
}

async function discoverAllThirdPartyExtensions(includeSystem = false) {
  let list = Array.isArray(extensionNames) ? [...extensionNames] : [];
  try {
    const res = await fetch("/api/extensions/discover");
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        list = data.map((d) => d.name).filter(Boolean);
        for (const d of data) {
          if (d?.name && d?.type && extensionTypes) {
            extensionTypes[d.name] = d.type;
          }
        }
      }
    }
  } catch {}

  const filtered = includeSystem
    ? list
    : list.filter((n) => n.startsWith("third-party/"));

  // 중복 제거 및 정렬 (켜진 것 우선, 이름순)
  const unique = Array.from(new Set(filtered));
  const metas = await Promise.all(unique.map((n) => fetchExtensionMeta(n)));
  return metas;
}

async function summarizeExtensionWithAI(meta) {
  const s = getSettings();
  const ctx = getContext();
  const service = ctx?.ConnectionManagerRequestService;
  if (!service?.sendRequest) {
    throw new Error("Connection Manager를 찾을 수 없습니다.");
  }
  const profileId = s.aiProfileId || extension_settings?.connectionManager?.selectedProfile || "";
  if (!profileId) {
    throw new Error("연결된 AI 프로필이 없습니다. 설정에서 프로필을 선택해주세요.");
  }

  const prompt = [
    "아래 SillyTavern 확장의 정보를 읽고, 한국어 1줄 설명(40자 이내)과 짧은 카테고리 태그 1개(UI, 번역, 프롬프트, RP보조, 연출, 편의 중 택1)만 JSON 없이 딱 아래 형식으로 출력하세요.",
    "형식: [태그] 한 줄 설명",
    `확장 이름: ${meta.displayName} (${meta.folder})`,
    meta.rawDesc ? `manifest 설명: ${meta.rawDesc}` : "",
    meta.readmeSnippet ? `README:\n${meta.readmeSnippet}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const res = await service.sendRequest(
    profileId,
    [{ role: "user", content: prompt }],
    2048,
    { stream: false, extractData: true, includePreset: false, includeInstruct: false },
    {}
  );
  const raw = String(typeof res === "string" ? res : res?.content || res?.text || "").trim();
  const match = raw.match(/^\[([^\]]+)\]\s*(.+)$/);
  if (match) {
    return { tag: match[1].trim(), summary: match[2].trim() };
  }
  return { tag: "기타", summary: raw.slice(0, 60) };
}

async function updateSingleExtension(meta, btnEl) {
  const orig = btnEl.textContent;
  btnEl.textContent = "⏳";
  btnEl.disabled = true;
  const headers =
    typeof getContext().getRequestHeaders === "function"
      ? getContext().getRequestHeaders()
      : { "Content-Type": "application/json" };
  try {
    const res = await fetch("/api/extensions/update", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        extensionName: meta.name,
        global: meta.type === "global",
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data?.isUpToDate) {
      toastr?.info?.(`'${meta.displayName}'은(는) 이미 최신입니다.`, "📦 확장 매니저");
    } else {
      pendingReload = true;
      document.getElementById("exm_reload_bar")?.classList.add("is-visible");
      toastr?.success?.(`'${meta.displayName}' 업데이트 완료! 새로고침하면 적용돼요.`, "📦 확장 매니저");
    }
  } catch (err) {
    toastr?.error?.(`업데이트 실패: ${err?.message || "오류"}`, "📦 확장 매니저");
  } finally {
    btnEl.textContent = orig;
    btnEl.disabled = false;
  }
}

async function openExtensionManagerModal() {
  const s = getSettings();
  const wrap = document.createElement("div");
  wrap.className = "exm-modal";
  wrap.innerHTML = `
    <div class="exm-toolbar">
      <input type="search" id="exm_search" class="text_pole" placeholder="🔍 확장 이름·설명 검색..." />
      <select id="exm_filter_state" class="text_pole">
        <option value="all">전체</option>
        <option value="enabled">켜진 것만</option>
        <option value="disabled">꺼진 것만</option>
      </select>
      <select id="exm_filter_tag" class="text_pole">
        <option value="all">모든 분류</option>
        <option value="UI">UI</option>
        <option value="번역">번역</option>
        <option value="프롬프트">프롬프트</option>
        <option value="RP보조">RP보조</option>
        <option value="연출">연출</option>
        <option value="편의">편의</option>
      </select>
    </div>

    <div class="exm-stats">
      <span id="exm_stat_text">불러오는 중...</span>
      <div style="display:flex; gap:6px; align-items:center;">
        <label style="display:flex; align-items:center; gap:4px; cursor:pointer;">
          <input type="checkbox" id="exm_inc_sys" />
          <span>기본 확장 포함</span>
        </label>
        <button type="button" id="exm_ai_batch" class="menu_button exm-mini-btn" title="설명이 없는 확장들을 AI로 한 줄 요약합니다">
          ✨ 빈 설명 AI 요약
        </button>
      </div>
    </div>

    <div class="exm-preset-bar" id="exm_preset_bar"></div>

    <div class="exm-reload-bar ${pendingReload ? "is-visible" : ""}" id="exm_reload_bar">
      <span>⚡ 켜고 끄기 변경사항이 있어요. 새로고침하면 적용됩니다!</span>
      <button type="button" id="exm_apply_reload" class="menu_button exm-primary-btn exm-mini-btn">🔄 지금 새로고침</button>
    </div>

    <div class="exm-list" id="exm_list"></div>
  `;

  let allMetas = [];
  let includeSystem = false;

  const renderPresets = () => {
    const bar = wrap.querySelector("#exm_preset_bar");
    if (!bar) return;
    bar.innerHTML = `<span style="font-weight:700; font-size:0.84em;">💾 모드 저장:</span>`;
    (s.presets || []).forEach((p, idx) => {
      const chip = document.createElement("span");
      chip.className = "exm-preset-chip";
      chip.innerHTML = `<span class="exm-preset-apply"></span><span class="exm-preset-del" title="삭제">×</span>`;
      chip.querySelector(".exm-preset-apply").textContent = p.name;
      chip.querySelector(".exm-preset-apply").addEventListener("click", async () => {
        const targetDisabled = new Set(p.disabled || []);
        targetDisabled.delete(SELF_EXT_KEY);
        const curDisabled = getDisabledSet();
        for (const m of allMetas) {
          if (m.name === SELF_EXT_KEY) continue;
          const shouldDisable = targetDisabled.has(m.name);
          const isDisabled = curDisabled.has(m.name);
          if (shouldDisable && !isDisabled) await disableExtension(m.name, false);
          if (!shouldDisable && isDisabled) await enableExtension(m.name, false);
        }
        pendingReload = true;
        wrap.querySelector("#exm_reload_bar")?.classList.add("is-visible");
        renderList();
        toastr?.success?.(`'${p.name}' 모드로 맞췄어요! 새로고침하면 적용됩니다.`, "📦 확장 매니저");
      });
      chip.querySelector(".exm-preset-del").addEventListener("click", (e) => {
        e.stopPropagation();
        s.presets.splice(idx, 1);
        saveSettings();
        renderPresets();
      });
      bar.appendChild(chip);
    });

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "menu_button exm-mini-btn";
    saveBtn.textContent = "+ 현재 상태 저장";
    saveBtn.addEventListener("click", async () => {
      const name = prompt("저장할 모드 이름을 입력하세요 (예: 평소 RP용, 초경량):");
      if (!name || !name.trim()) return;
      s.presets.push({
        name: name.trim(),
        disabled: Array.from(getDisabledSet()),
      });
      saveSettings();
      renderPresets();
    });
    bar.appendChild(saveBtn);
  };

  const renderList = () => {
    const q = (wrap.querySelector("#exm_search")?.value || "").trim().toLowerCase();
    const stateFilter = wrap.querySelector("#exm_filter_state")?.value || "all";
    const tagFilter = wrap.querySelector("#exm_filter_tag")?.value || "all";
    const disabledSet = getDisabledSet();

    const sorted = [...allMetas].sort((a, b) => {
      const da = disabledSet.has(a.name) ? 1 : 0;
      const db = disabledSet.has(b.name) ? 1 : 0;
      if (da !== db) return da - db;
      return a.displayName.localeCompare(b.displayName, "ko");
    });

    const enabledCount = allMetas.filter((m) => !disabledSet.has(m.name)).length;
    const statEl = wrap.querySelector("#exm_stat_text");
    if (statEl) {
      statEl.textContent = `전체 ${allMetas.length}개 · 켜짐 ${enabledCount}개 · 꺼짐 ${allMetas.length - enabledCount}개`;
    }

    const listEl = wrap.querySelector("#exm_list");
    if (!listEl) return;
    listEl.innerHTML = "";

    const filtered = sorted.filter((m) => {
      const isOff = disabledSet.has(m.name);
      if (stateFilter === "enabled" && isOff) return false;
      if (stateFilter === "disabled" && !isOff) return false;
      const note = s.notes?.[m.name] || {};
      if (tagFilter !== "all" && note.tag !== tagFilter) return false;
      if (q) {
        const hay = `${m.displayName} ${m.folder} ${note.summary || ""} ${m.rawDesc || ""} ${note.tag || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="exm-hint" style="padding:16px; text-align:center;">조건에 맞는 확장이 없어요.</div>`;
      return;
    }

    for (const meta of filtered) {
      const isOff = disabledSet.has(meta.name);
      const isSelf = meta.name === SELF_EXT_KEY;
      const note = s.notes?.[meta.name] || {};
      const descText = note.summary || meta.rawDesc || "설명이 없습니다. (✏️ 메모 또는 ✨ 요약 버튼으로 추가)";

      const card = document.createElement("div");
      card.className = `exm-card ${isOff ? "is-disabled" : ""}`;
      card.innerHTML = `
        <div class="exm-card-top">
          <div class="exm-card-title-wrap">
            <span class="exm-card-title"></span>
            ${note.tag ? `<span class="exm-badge"></span>` : ""}
            ${meta.version ? `<span class="exm-badge">v${meta.version}</span>` : ""}
          </div>
          <div class="exm-card-actions">
            ${meta.type !== "system" ? `<button type="button" class="menu_button exm-mini-btn exm-upd" title="이 확장만 업데이트 확인">🔄</button>` : ""}
            <button type="button" class="menu_button exm-mini-btn exm-ai1" title="AI로 한 줄 요약">✨</button>
            <button type="button" class="menu_button exm-mini-btn exm-memo" title="직접 한 줄 메모 수정">✏️</button>
            <label class="exm-switch" title="${isSelf ? "확장 매니저 본인은 끌 수 없어요" : "켜기/끄기"}">
              <input type="checkbox" class="exm-toggle" ${!isOff ? "checked" : ""} ${isSelf ? "disabled" : ""} />
              <span class="exm-slider"></span>
            </label>
          </div>
        </div>
        <div class="exm-desc"></div>
        <div class="exm-meta"></div>
      `;
      card.querySelector(".exm-card-title").textContent = meta.displayName;
      if (note.tag) card.querySelector(".exm-badge").textContent = note.tag;
      card.querySelector(".exm-desc").textContent = descText;
      card.querySelector(".exm-meta").textContent = meta.name;

      card.querySelector(".exm-toggle")?.addEventListener("change", async (e) => {
        const checked = e.target.checked;
        if (checked) await enableExtension(meta.name, false);
        else await disableExtension(meta.name, false);
        pendingReload = true;
        wrap.querySelector("#exm_reload_bar")?.classList.add("is-visible");
        card.classList.toggle("is-disabled", !checked);
        const curDis = getDisabledSet();
        const enCnt = allMetas.filter((x) => !curDis.has(x.name)).length;
        if (statEl) {
          statEl.textContent = `전체 ${allMetas.length}개 · 켜짐 ${enCnt}개 · 꺼짐 ${allMetas.length - enCnt}개`;
        }
      });

      card.querySelector(".exm-upd")?.addEventListener("click", (e) => {
        updateSingleExtension(meta, e.currentTarget);
      });

      card.querySelector(".exm-ai1")?.addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        const orig = btn.textContent;
        btn.textContent = "⏳";
        btn.disabled = true;
        try {
          const res = await summarizeExtensionWithAI(meta);
          s.notes[meta.name] = res;
          saveSettings();
          renderList();
        } catch (err) {
          toastr?.error?.(err?.message || "AI 요약 실패", "📦 확장 매니저");
        } finally {
          btn.textContent = orig;
          btn.disabled = false;
        }
      });

      card.querySelector(".exm-memo")?.addEventListener("click", () => {
        const cur = note.summary || meta.rawDesc || "";
        const next = prompt(`'${meta.displayName}'의 한 줄 메모를 입력하세요:`, cur);
        if (next === null) return;
        const tag = prompt("분류 태그를 입력하세요 (UI / 번역 / 프롬프트 / RP보조 / 연출 / 편의 등):", note.tag || "편의");
        s.notes[meta.name] = {
          summary: next.trim(),
          tag: (tag || "").trim() || "편의",
        };
        saveSettings();
        renderList();
      });

      listEl.appendChild(card);
    }
  };

  wrap.querySelector("#exm_search")?.addEventListener("input", renderList);
  wrap.querySelector("#exm_filter_state")?.addEventListener("change", renderList);
  wrap.querySelector("#exm_filter_tag")?.addEventListener("change", renderList);
  wrap.querySelector("#exm_apply_reload")?.addEventListener("click", () => location.reload());
  wrap.querySelector("#exm_inc_sys")?.addEventListener("change", async (e) => {
    includeSystem = Boolean(e.target.checked);
    allMetas = await discoverAllThirdPartyExtensions(includeSystem);
    renderList();
  });

  wrap.querySelector("#exm_ai_batch")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const targets = allMetas.filter((m) => !s.notes?.[m.name]?.summary && m.type !== "system");
    if (targets.length === 0) {
      toastr?.info?.("모든 확장에 이미 설명이 있어요!", "📦 확장 매니저");
      return;
    }
    if (!confirm(`설명이 저장되지 않은 ${targets.length}개 확장을 AI로 한 줄 요약할까요?`)) return;
    btn.disabled = true;
    let done = 0;
    for (const m of targets) {
      btn.textContent = `⏳ ${++done}/${targets.length}`;
      try {
        s.notes[m.name] = await summarizeExtensionWithAI(m);
        saveSettings();
      } catch (err) {
        toastr?.error?.(err?.message || "중단됨", "📦 확장 매니저");
        break;
      }
    }
    btn.textContent = "✨ 빈 설명 AI 요약";
    btn.disabled = false;
    renderList();
  });

  // 팝업 먼저 열고 비동기로 0.1초 내 목록 채우기
  const popupPromise = callGenericPopup(wrap, POPUP_TYPE.TEXT, "", {
    wide: true,
    large: true,
    allowVerticalScrolling: false,
    okButton: "닫기",
  });

  allMetas = await discoverAllThirdPartyExtensions(includeSystem);
  renderPresets();
  renderList();

  await popupPromise;
}

function populateProfileDropdown() {
  const select = document.getElementById("exm_ai_profile");
  if (!select) return;
  const s = getSettings();
  const profiles = extension_settings?.connectionManager?.profiles || [];
  select.innerHTML = `<option value="">-- 현재 연결된 프로필 사용 --</option>`;
  for (const p of profiles) {
    if (!p?.id) continue;
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.name || p.id;
    if (p.id === s.aiProfileId) opt.selected = true;
    select.appendChild(opt);
  }
}

function syncWandMenu() {
  const s = getSettings();
  const existing = document.getElementById("exm_wand_item");
  if (!s.showInWandMenu) {
    existing?.remove();
    return;
  }
  if (existing) return;
  const menu = document.getElementById("extensionsMenu");
  if (!menu) return;

  const item = document.createElement("div");
  item.id = "exm_wand_item";
  item.className = "list-group-item flex-container flexGap5 interactable";
  item.innerHTML = `<div style="width:1.25em; text-align:center;">📦</div><span>확장 매니저 열기</span>`;
  item.addEventListener("click", () => {
    if (typeof jQuery !== "undefined") jQuery("#extensionsMenu").hide();
    else menu.style.display = "none";
    openExtensionManagerModal();
  });
  menu.appendChild(item);
}

async function selfUpdateExtension() {
  const statusEl = document.getElementById("exm_status_msg");
  if (statusEl) statusEl.textContent = "업데이트 확인 중...";
  const headers =
    typeof getContext().getRequestHeaders === "function"
      ? getContext().getRequestHeaders()
      : { "Content-Type": "application/json" };

  const tryReq = async (global) => {
    const res = await fetch("/api/extensions/update", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ extensionName: "st-extension-manager", global }),
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  };

  try {
    let data;
    try { data = await tryReq(false); } catch { data = await tryReq(true); }
    const msg = data?.isUpToDate
      ? "✅ 이미 최신 버전입니다!"
      : "✅ 업데이트 완료! 새로고침해 주세요.";
    if (statusEl) statusEl.textContent = msg;
    toastr?.success?.(msg, "📦 확장 매니저");
  } catch (err) {
    const msg = `업데이트 실패: ${err?.message || "오류"}`;
    if (statusEl) statusEl.textContent = msg;
    toastr?.error?.(msg, "📦 확장 매니저");
  }
}

jQuery(async () => {
  const htmlUrl = new URL("./settings.html", import.meta.url);
  const html = await fetch(htmlUrl, { cache: "no-store" }).then((r) => r.text());
  const container =
    document.getElementById("extensions_settings2") ||
    document.getElementById("extensions_settings");
  if (!container) return;

  container.insertAdjacentHTML("beforeend", html);
  const s = getSettings();

  const wandCb = document.getElementById("exm_wand_menu");
  if (wandCb) {
    wandCb.checked = Boolean(s.showInWandMenu);
    wandCb.addEventListener("change", () => {
      s.showInWandMenu = wandCb.checked;
      saveSettings();
      syncWandMenu();
    });
  }

  populateProfileDropdown();
  document.getElementById("exm_ai_profile")?.addEventListener("change", (e) => {
    s.aiProfileId = e.target.value;
    saveSettings();
  });
  document.getElementById("exm_refresh_profiles")?.addEventListener("click", populateProfileDropdown);
  document.getElementById("exm_open_manager")?.addEventListener("click", openExtensionManagerModal);
  document.getElementById("exm_update_btn")?.addEventListener("click", selfUpdateExtension);

  syncWandMenu();
});
