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

const DEFAULT_CATEGORIES = ["UI", "번역", "프롬프트", "RP보조", "연출", "편의"];

const DEFAULT_SETTINGS = {
  showInWandMenu: true,
  aiProfileId: "",
  categories: [...DEFAULT_CATEGORIES],
  // { [extName]: { summary: string, tag: string } }
  notes: {},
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
  const jsFile = manifest?.js || "";
  const cssFile = manifest?.css || "";
  let rawDesc = manifest?.description || "";
  let readmeSnippet = "";
  let codeSnippet = "";

  // 설명이 없거나 짧으면 README.md 앞부분을 가볍게 읽어 요약 재료로 활용
  try {
    const r = await fetch(`/scripts/extensions/${extName}/README.md`, { cache: "no-cache" });
    if (r.ok) {
      const md = await r.text();
      readmeSnippet = md.slice(0, 1400);
      if (!rawDesc) {
        const lines = md
          .split(/\r?\n/)
          .map((l) =>
            l
              .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
              .replace(/^#+\s*/, "")
              .replace(/^>\s*/, "")
              .replace(/[*_`]/g, "")
              .trim()
          )
          .filter(
            (l) =>
              l.length >= 6 &&
              !/^!\[/.test(l) &&
              !/^https?:\/\//.test(l) &&
              !/^(english|한국어|korean|日本語|中文)(\s*\|\s*(english|한국어|korean|日本語|中文))+$/i.test(l)
          );
        rawDesc = lines.slice(0, 2).join(" · ").slice(0, 140);
      }
    }
  } catch {}

  if (!rawDesc && !readmeSnippet) {
    try {
      const entryFile = jsFile || "index.js";
      const jr = await fetch(`/scripts/extensions/${extName}/${entryFile}`, { cache: "no-cache" });
      if (jr.ok) {
        codeSnippet = (await jr.text()).slice(0, 1200);
      }
    } catch {}
  }

  const info = {
    name: extName,
    folder,
    type: extensionTypes?.[extName] || (extName.startsWith("third-party/") ? "local" : "system"),
    displayName,
    version,
    homePage,
    jsFile,
    cssFile,
    rawDesc,
    readmeSnippet,
    codeSnippet,
    autoTag: inferAutoTag(displayName, folder, rawDesc),
    codeBytes: null,
    hasUpdate: false,
  };
  metaCache.set(extName, info);
  return info;
}

function inferAutoTag(displayName, folder, rawDesc) {
  const matchRules = (t) => {
    if (/(프롬프트|prompt|preset|프리셋|토글|toggle|ooc|regex|정규식|주입|inject|로어북|lorebook|world\s*info)/.test(t)) return "프롬프트";
    if (/(노트|기억|요약|일기|편지|속마음|메시지|imessage|인풋|대필|리롤|reroll|소믈리에|sommelier|비교|comparator|백업|로그|상태창|status)/.test(t)) return "RP보조";
    if (/(번역|translat|papago|deepl|glm-fast|tl-|silly-pop|phrase-desk|verba)/.test(t)) return "번역";
    if (/(테마|theme|css|ui|폰트|font|꾸미|deco|topbar|bar|icon|배경|layout|korfont|키보드)/.test(t)) return "UI";
    if (/(연출|효과|소리|sound|bgm|tts|이미지|image|expression|표정|cg|카드|card|큐카드|cue)/.test(t)) return "연출";
    return "";
  };
  // 1순위: 확장 이름과 폴더명으로 먼저 판별 (설명 속 부가 단어 오분류 방지)
  const byTitle = matchRules(`${displayName || ""} ${folder || ""}`.toLowerCase());
  if (byTitle) return byTitle;
  // 2순위: 설명 텍스트로 보조 판별
  const byDesc = matchRules(String(rawDesc || "").toLowerCase());
  return byDesc || "편의";
}

async function measureExtensionCodeSize(meta) {
  if (meta.codeBytes !== null) return meta;
  let bytes = 0;
  const files = [meta.jsFile, meta.cssFile].filter(Boolean);
  if (files.length === 0) files.push("index.js", "style.css");

  await Promise.all(
    files.map(async (f) => {
      try {
        const res = await fetch(`/scripts/extensions/${meta.name}/${f}`, { cache: "no-cache" });
        if (!res.ok) return;
        const txt = await res.text();
        bytes += new TextEncoder().encode(txt).length;
      } catch {}
    })
  );

  meta.codeBytes = bytes;
  return meta;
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

  const catList = Array.isArray(s.categories) && s.categories.length > 0 ? s.categories : DEFAULT_CATEGORIES;
  const prompt = [
    `아래 SillyTavern 확장의 정보를 읽고, 한국어 1줄 설명(40자 이내)과 카테고리 태그 1개(${catList.join(", ")} 중 택1)만 JSON 없이 딱 아래 형식으로 출력하세요.`,
    "형식: [태그] 한 줄 설명",
    `확장 이름: ${meta.displayName} (${meta.folder})`,
    meta.rawDesc ? `manifest 설명: ${meta.rawDesc}` : "",
    meta.readmeSnippet ? `README:\n${meta.readmeSnippet}` : "",
    !meta.readmeSnippet && meta.codeSnippet ? `코드 앞부분:\n${meta.codeSnippet}` : "",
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

async function checkSingleExtensionVersion(meta) {
  const headers =
    typeof getContext().getRequestHeaders === "function"
      ? getContext().getRequestHeaders()
      : { "Content-Type": "application/json" };

  const tryVer = async (extParam, global) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch("/api/extensions/version", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ extensionName: extParam, global }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  };

  const candidates = [
    { ext: meta.folder, g: meta.type === "global" },
    { ext: meta.name, g: meta.type === "global" },
  ];
  for (const c of candidates) {
    try {
      const data = await tryVer(c.ext, c.g);
      meta.hasUpdate = data?.isUpToDate === false;
      meta.checkFailed = false;
      return meta.hasUpdate;
    } catch (e) {
      if (e.status !== 404) break;
    }
  }
  meta.hasUpdate = false;
  meta.checkFailed = true;
  return false;
}

async function updateSingleExtension(meta, btnEl, onUpdated) {
  const orig = btnEl.textContent;
  btnEl.textContent = "⏳";
  btnEl.disabled = true;
  const headers =
    typeof getContext().getRequestHeaders === "function"
      ? getContext().getRequestHeaders()
      : { "Content-Type": "application/json" };

  const tryReq = async (extParam, global) => {
    const res = await fetch("/api/extensions/update", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        extensionName: extParam,
        global,
      }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      const err = new Error(txt || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  };

  const candidates = [
    { ext: meta.folder, g: meta.type === "global" },
    { ext: meta.name, g: meta.type === "global" },
    { ext: `/${meta.folder}`, g: meta.type === "global" },
    { ext: meta.folder, g: meta.type !== "global" },
  ];

  try {
    let data = null;
    let lastErr = null;
    for (const c of candidates) {
      try {
        data = await tryReq(c.ext, c.g);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        if (e.status !== 404) break;
      }
    }
    if (lastErr) throw lastErr;

    if (data?.isUpToDate) {
      toastr?.info?.(`'${meta.displayName}'은(는) 이미 최신입니다.`, "📦 확장 매니저");
    } else {
      pendingReload = true;
      meta.hasUpdate = false;
      document.getElementById("exm_reload_bar")?.classList.add("is-visible");
      onUpdated?.();
      toastr?.success?.(`'${meta.displayName}' 업데이트 완료! 새로고침하면 적용돼요.`, "📦 확장 매니저");
    }
  } catch (err) {
    const rawMsg = String(err?.message || "오류");
    const friendly = /404|not found/i.test(rawMsg)
      ? "업데이트 불가 (깃허브 저장소가 아닌 수동 설치 확장이거나 경로를 찾을 수 없음)"
      : rawMsg;
    toastr?.error?.(friendly, "📦 확장 매니저");
  } finally {
    btnEl.textContent = orig;
    btnEl.disabled = false;
  }
}

async function installNewExtension(url, btnEl) {
  const cleanUrl = String(url || "").trim();
  if (!cleanUrl) {
    toastr?.warning?.("설치할 깃허브 주소를 입력해 주세요.", "📦 확장 매니저");
    return false;
  }
  const orig = btnEl.textContent;
  btnEl.textContent = "⏳ 설치 중...";
  btnEl.disabled = true;
  const headers =
    typeof getContext().getRequestHeaders === "function"
      ? getContext().getRequestHeaders()
      : { "Content-Type": "application/json" };
  try {
    const res = await fetch("/api/extensions/install", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ url: cleanUrl, global: false }),
    });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => "");
      throw new Error(errTxt || `HTTP ${res.status}`);
    }
    pendingReload = true;
    document.getElementById("exm_reload_bar")?.classList.add("is-visible");
    toastr?.success?.("설치 완료! 새로고침하면 새 확장이 적용됩니다.", "📦 확장 매니저");
    return true;
  } catch (err) {
    toastr?.error?.(`설치 실패: ${err?.message || "오류"}`, "📦 확장 매니저");
    return false;
  } finally {
    btnEl.textContent = orig;
    btnEl.disabled = false;
  }
}

async function deleteSingleExtension(meta) {
  if (meta.name === SELF_EXT_KEY) return false;
  const ok = await callGenericPopup(
    `정말 '${meta.displayName}' (${meta.folder}) 확장을 삭제할까요?\n(실제 확장 폴더가 삭제됩니다)`,
    POPUP_TYPE.CONFIRM,
    "",
    { okButton: "삭제", cancelButton: "취소" }
  );
  if (!ok) return false;

  const headers =
    typeof getContext().getRequestHeaders === "function"
      ? getContext().getRequestHeaders()
      : { "Content-Type": "application/json" };
  try {
    const res = await fetch("/api/extensions/delete", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        extensionName: meta.folder,
        global: meta.type === "global",
      }),
    });
    if (!res.ok) throw new Error(await res.text().catch(() => `HTTP ${res.status}`));
    metaCache.delete(meta.name);
    pendingReload = true;
    document.getElementById("exm_reload_bar")?.classList.add("is-visible");
    toastr?.success?.(`'${meta.displayName}' 삭제 완료! 새로고침하면 반영됩니다.`, "📦 확장 매니저");
    return true;
  } catch (err) {
    toastr?.error?.(`삭제 실패: ${err?.message || "오류"}`, "📦 확장 매니저");
    return false;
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
      <select id="exm_filter_tag" class="text_pole"></select>
      <button type="button" id="exm_manage_cats" class="menu_button exm-mini-btn" title="카테고리 추가·삭제">🏷️</button>
      <select id="exm_sort_by" class="text_pole">
        <option value="enabled">정렬: 켜진 순</option>
        <option value="name">정렬: 이름순</option>
        <option value="size_desc">정렬: 코드 큰 순</option>
        <option value="size_asc">정렬: 코드 작은 순</option>
      </select>
    </div>

    <div class="exm-install-bar">
      <input type="text" id="exm_install_url" class="text_pole" placeholder="➕ 새 확장 깃허브 주소(.git) 붙여넣기..." />
      <button type="button" id="exm_install_btn" class="menu_button exm-mini-btn exm-primary-btn">설치</button>
    </div>

    <div class="exm-stats">
      <span id="exm_stat_text">불러오는 중...</span>
      <div style="display:flex; gap:6px; align-items:center;">
        <label style="display:flex; align-items:center; gap:4px; cursor:pointer;">
          <input type="checkbox" id="exm_inc_sys" />
          <span>기본 확장 포함</span>
        </label>
        <button type="button" id="exm_check_updates" class="menu_button exm-mini-btn" title="누를 때만 전체 확장 업데이트 여부를 확인합니다">
          🔍 업데이트 확인
        </button>
        <button type="button" id="exm_ai_batch" class="menu_button exm-mini-btn" title="설명이 없는 확장들을 AI로 한 줄 요약합니다">
          ✨ 빈 설명 AI 요약
        </button>
      </div>
    </div>

    <div class="exm-update-bar" id="exm_update_bar">
      <span id="exm_update_text">⬆️ 새 업데이트가 있습니다!</span>
      <button type="button" id="exm_batch_update" class="menu_button exm-primary-btn exm-mini-btn">🚀 일괄 업데이트</button>
    </div>

    <div class="exm-reload-bar ${pendingReload ? "is-visible" : ""}" id="exm_reload_bar">
      <span>✅ 자동 저장됨 — 원하는 만큼 다 껐다 켠 뒤, 마지막에 한 번만 새로고침하세요!</span>
      <button type="button" id="exm_apply_reload" class="menu_button exm-primary-btn exm-mini-btn">🔄 지금 새로고침</button>
    </div>

    <div class="exm-list" id="exm_list"></div>
  `;

  let allMetas = [];
  let includeSystem = false;
  const initialDisabledSet = getDisabledSet();

  const renderCategorySelect = () => {
    const sel = wrap.querySelector("#exm_filter_tag");
    if (!sel) return;
    const prev = sel.value || "all";
    const cats = Array.isArray(s.categories) && s.categories.length > 0 ? s.categories : DEFAULT_CATEGORIES;
    sel.innerHTML = `<option value="all">모든 분류</option>`;
    for (const c of cats) {
      const opt = document.createElement("option");
      opt.value = c;
      opt.textContent = c;
      sel.appendChild(opt);
    }
    sel.value = cats.includes(prev) ? prev : "all";
  };
  renderCategorySelect();

  const openCategoryManagerPopup = async () => {
    if (!Array.isArray(s.categories) || s.categories.length === 0) {
      s.categories = [...DEFAULT_CATEGORIES];
    }
    const cWrap = document.createElement("div");
    cWrap.style.cssText = "display:flex; flex-direction:column; gap:10px; text-align:left;";

    const renderChips = () => {
      cWrap.innerHTML = `
        <div style="font-weight:700;">🏷️ 내 카테고리 관리</div>
        <div id="exm_cat_chips" style="display:flex; flex-wrap:wrap; gap:6px;"></div>
        <div style="display:flex; gap:6px;">
          <input type="text" id="exm_new_cat" class="text_pole" placeholder="새 카테고리 이름 (예: 필수, 테스트중, 가끔 씀)" style="flex:1;" />
          <button type="button" id="exm_add_cat_btn" class="menu_button" style="width:auto;">추가</button>
        </div>
      `;
      const chips = cWrap.querySelector("#exm_cat_chips");
      s.categories.forEach((cat, idx) => {
        const chip = document.createElement("span");
        chip.className = "exm-preset-chip";
        chip.innerHTML = `<span class="c-name"></span>${s.categories.length > 1 ? `<span class="exm-preset-del" title="삭제">×</span>` : ""}`;
        chip.querySelector(".c-name").textContent = cat;
        chip.querySelector(".exm-preset-del")?.addEventListener("click", () => {
          s.categories.splice(idx, 1);
          saveSettings();
          renderChips();
          renderCategorySelect();
          renderList();
        });
        chips.appendChild(chip);
      });
      const doAdd = () => {
        const val = cWrap.querySelector("#exm_new_cat")?.value?.trim();
        if (!val || s.categories.includes(val)) return;
        s.categories.push(val);
        saveSettings();
        renderChips();
        renderCategorySelect();
      };
      cWrap.querySelector("#exm_add_cat_btn")?.addEventListener("click", doAdd);
      cWrap.querySelector("#exm_new_cat")?.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); doAdd(); }
      });
    };
    renderChips();
    await callGenericPopup(cWrap, POPUP_TYPE.TEXT, "", { okButton: "닫기" });
  };

  const openNoteEditorPopup = async (meta, effectiveTag) => {
    const note = s.notes?.[meta.name] || {};
    const cats = Array.isArray(s.categories) && s.categories.length > 0 ? s.categories : DEFAULT_CATEGORIES;
    const eWrap = document.createElement("div");
    eWrap.style.cssText = "display:flex; flex-direction:column; gap:10px; text-align:left;";
    eWrap.innerHTML = `
      <div style="font-weight:700;">✏️ ${meta.displayName}</div>
      <div style="display:flex; flex-direction:column; gap:4px;">
        <label style="font-size:0.86em; font-weight:600;">분류 카테고리</label>
        <select id="exm_ed_cat" class="text_pole"></select>
      </div>
      <div style="display:flex; flex-direction:column; gap:4px;">
        <label style="font-size:0.86em; font-weight:600;">한 줄 설명 / 메모</label>
        <input type="text" id="exm_ed_sum" class="text_pole" placeholder="비우면 원본 설명이 표시됩니다" />
      </div>
      ${note.summary ? `<div><button type="button" id="exm_ed_restore" class="menu_button" style="width:auto;">↩️ 원본 설명으로 복원</button></div>` : ""}
    `;
    const sel = eWrap.querySelector("#exm_ed_cat");
    const optList = cats.includes(effectiveTag) ? cats : [effectiveTag, ...cats];
    for (const c of optList) {
      const o = document.createElement("option");
      o.value = c;
      o.textContent = c;
      if (c === effectiveTag) o.selected = true;
      sel.appendChild(o);
    }
    const sumInp = eWrap.querySelector("#exm_ed_sum");
    if (sumInp) sumInp.value = note.summary || meta.rawDesc || "";

    let restored = false;
    eWrap.querySelector("#exm_ed_restore")?.addEventListener("click", () => {
      restored = true;
      if (sumInp) sumInp.value = meta.rawDesc || "";
      toastr?.info?.("원본 설명으로 복원할 준비가 됐어요. 저장을 눌러주세요!", "📦 확장 매니저");
    });

    const ok = await callGenericPopup(eWrap, POPUP_TYPE.CONFIRM, "", { okButton: "저장", cancelButton: "취소" });
    if (!ok) return;

    const nextSum = restored ? "" : (sumInp?.value?.trim() || "");
    s.notes[meta.name] = {
      summary: nextSum === meta.rawDesc ? "" : nextSum,
      tag: sel?.value || effectiveTag,
    };
    saveSettings();
    renderList();
  };

  const normKey = (str) =>
    String(str || "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, "");

  const findExtensionDrawer = (meta) => {
    const drawers = Array.from(
      document.querySelectorAll("#extensions_settings .inline-drawer, #extensions_settings2 .inline-drawer")
    );
    if (drawers.length === 0) return null;

    const dispNorm = normKey(meta.displayName);
    const folderNorm = normKey(meta.folder).replace(/^st/, "");

    for (const d of drawers) {
      const headerEl = d.querySelector(".inline-drawer-header b, .inline-drawer-header span, .inline-drawer-header");
      const headNorm = normKey(headerEl?.textContent || "");
      if (dispNorm.length >= 2 && headNorm && (headNorm === dispNorm || headNorm.includes(dispNorm) || dispNorm.includes(headNorm))) {
        return d;
      }
      const idPool = [d.id, d.firstElementChild?.id, ...Array.from(d.querySelectorAll("[id]")).slice(0, 4).map((el) => el.id)]
        .map(normKey)
        .filter(Boolean);
      if (folderNorm.length >= 3 && idPool.some((id) => id.includes(folderNorm))) {
        return d;
      }
    }
    return null;
  };

  const jumpToExtensionSettings = (meta) => {
    const drawer = findExtensionDrawer(meta);
    if (!drawer) {
      toastr?.info?.("이 확장은 확장 탭에 별도 설정 서랍이 없어요.", "📦 확장 매니저");
      return;
    }

    // 현재 매니저 팝업만 정확히 닫기 (본문 안의 .menu_button 오클릭 방지)
    const popupEl = wrap.closest("dialog, .popup");
    const closeBtn = popupEl?.querySelector(".popup-controls .popup-button-ok, .popup-controls .menu_button, .popup-button-ok");
    if (closeBtn) {
      closeBtn.click();
    } else if (typeof popupEl?.close === "function") {
      popupEl.close();
    }

    setTimeout(() => {
      const extBtn = document.querySelector("#extensions-settings-button .drawer-toggle");
      const extDrawerContent = document.querySelector("#extensions-settings-button .drawer-content, #rm_extensions_block");
      const isClosed =
        extDrawerContent &&
        !extDrawerContent.classList.contains("openDrawer") &&
        getComputedStyle(extDrawerContent).display === "none";
      if (isClosed && extBtn) {
        extBtn.click();
      }

      setTimeout(() => {
        const content = drawer.querySelector(".inline-drawer-content");
        const isDrawerClosed = content && getComputedStyle(content).display === "none";
        if (isDrawerClosed) {
          drawer.querySelector(".inline-drawer-toggle")?.click();
        }
        // 바깥 전체 화면(상단 도구모음)이 밀리지 않게 설정 패널 내부 스크롤만 이동
        let scroller = drawer.parentElement;
        while (scroller && scroller !== document.body && scroller !== document.documentElement) {
          const ov = getComputedStyle(scroller).overflowY;
          if ((ov === "auto" || ov === "scroll") && scroller.scrollHeight > scroller.clientHeight) {
            break;
          }
          scroller = scroller.parentElement;
        }
        if (scroller && scroller !== document.body && scroller !== document.documentElement) {
          const topOffset =
            drawer.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 8;
          scroller.scrollTo({ top: Math.max(0, topOffset), behavior: "smooth" });
        }
        drawer.classList.add("exm-jump-highlight");
        setTimeout(() => drawer.classList.remove("exm-jump-highlight"), 1800);
      }, 150);
    }, 120);
  };

  const renderList = () => {
    const q = (wrap.querySelector("#exm_search")?.value || "").trim().toLowerCase();
    const stateFilter = wrap.querySelector("#exm_filter_state")?.value || "all";
    const tagFilter = wrap.querySelector("#exm_filter_tag")?.value || "all";
    const sortBy = wrap.querySelector("#exm_sort_by")?.value || "enabled";
    const disabledSet = getDisabledSet();

    const sorted = [...allMetas].sort((a, b) => {
      if (sortBy === "size_desc") {
        return (b.codeBytes || 0) - (a.codeBytes || 0);
      }
      if (sortBy === "size_asc") {
        return (a.codeBytes ?? 99999999) - (b.codeBytes ?? 99999999);
      }
      if (sortBy === "name") {
        return a.displayName.localeCompare(b.displayName, "ko");
      }
      const da = disabledSet.has(a.name) ? 1 : 0;
      const db = disabledSet.has(b.name) ? 1 : 0;
      if (da !== db) return da - db;
      return a.displayName.localeCompare(b.displayName, "ko");
    });

    const updatable = allMetas.filter((m) => m.hasUpdate);
    const updBar = wrap.querySelector("#exm_update_bar");
    const updTxt = wrap.querySelector("#exm_update_text");
    if (updBar) {
      updBar.classList.toggle("is-visible", updatable.length > 0);
      if (updTxt) updTxt.textContent = `⬆️ 업데이트 가능 ${updatable.length}개 (개별 🔄 클릭 또는 일괄 적용)`;
    }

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
      const effectiveTag = note.tag || m.autoTag || "편의";
      if (tagFilter !== "all" && effectiveTag !== tagFilter) return false;
      if (q) {
        const hay = `${m.displayName} ${m.folder} ${note.summary || ""} ${m.rawDesc || ""} ${effectiveTag}`.toLowerCase();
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
      const isChanged = isOff !== initialDisabledSet.has(meta.name);
      const isSelf = meta.name === SELF_EXT_KEY;
      const note = s.notes?.[meta.name] || {};
      const effectiveTag = note.tag || meta.autoTag || "편의";
      const hasDrawer = !isOff && Boolean(findExtensionDrawer(meta));
      const descText = note.summary || meta.rawDesc || "설명이 없습니다. (✏️ 메모 또는 ✨ 요약 버튼으로 추가)";
      const sizeLabel =
        meta.codeBytes !== null && meta.codeBytes > 0
          ? ` · ${Math.max(1, Math.round(meta.codeBytes / 1024))}KB`
          : "";

      const card = document.createElement("div");
      card.className = `exm-card ${isOff ? "is-disabled" : ""}`;
      card.innerHTML = `
        <div class="exm-card-top">
          <div class="exm-card-title-wrap">
            <span class="exm-card-title"></span>
            <span class="exm-badge exm-tag-badge"></span>
            ${meta.hasUpdate ? `<span class="exm-badge exm-badge-update">⬆️ 업데이트 가능</span>` : ""}
            ${isChanged ? `<span class="exm-badge exm-badge-changed">⚡ 변경됨</span>` : ""}
            ${meta.version ? `<span class="exm-badge">v${meta.version}</span>` : ""}
          </div>
          <div class="exm-card-actions">
            ${hasDrawer ? `<button type="button" class="menu_button exm-mini-btn exm-go-set" title="실리 확장 탭에서 이 확장 설정 바로 열기">⚙️</button>` : ""}
            ${meta.type !== "system" ? `<button type="button" class="menu_button exm-mini-btn exm-upd" title="이 확장만 업데이트 확인">🔄</button>` : ""}
            <button type="button" class="menu_button exm-mini-btn exm-ai1" title="AI로 한 줄 요약">✨</button>
            <button type="button" class="menu_button exm-mini-btn exm-memo" title="직접 한 줄 메모 수정">✏️</button>
            ${meta.type !== "system" && !isSelf ? `<button type="button" class="menu_button exm-mini-btn exm-del" title="확장 삭제">🗑️</button>` : ""}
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
      card.querySelector(".exm-tag-badge").textContent = effectiveTag;
      card.querySelector(".exm-desc").textContent = descText;
      card.querySelector(".exm-meta").textContent = `${meta.name}${sizeLabel}`;

      card.querySelector(".exm-toggle")?.addEventListener("change", async (e) => {
        const checked = e.target.checked;
        if (checked) await enableExtension(meta.name, false);
        else await disableExtension(meta.name, false);
        pendingReload = true;
        wrap.querySelector("#exm_reload_bar")?.classList.add("is-visible");
        renderList();
      });

      card.querySelector(".exm-go-set")?.addEventListener("click", () => {
        jumpToExtensionSettings(meta);
      });

      card.querySelector(".exm-upd")?.addEventListener("click", (e) => {
        updateSingleExtension(meta, e.currentTarget, renderList);
      });

      card.querySelector(".exm-del")?.addEventListener("click", async () => {
        const removed = await deleteSingleExtension(meta);
        if (removed) {
          allMetas = allMetas.filter((x) => x.name !== meta.name);
          renderList();
        }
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
        openNoteEditorPopup(meta, effectiveTag);
      });

      listEl.appendChild(card);
    }
  };

  wrap.querySelector("#exm_search")?.addEventListener("input", renderList);
  wrap.querySelector("#exm_filter_state")?.addEventListener("change", renderList);
  wrap.querySelector("#exm_filter_tag")?.addEventListener("change", renderList);
  wrap.querySelector("#exm_manage_cats")?.addEventListener("click", openCategoryManagerPopup);
  wrap.querySelector("#exm_sort_by")?.addEventListener("change", async () => {
    const sortBy = wrap.querySelector("#exm_sort_by")?.value;
    if (sortBy === "size_desc" || sortBy === "size_asc") {
      await Promise.all(allMetas.map((m) => measureExtensionCodeSize(m)));
    }
    renderList();
  });
  wrap.querySelector("#exm_install_btn")?.addEventListener("click", async (e) => {
    const inp = wrap.querySelector("#exm_install_url");
    const ok = await installNewExtension(inp?.value, e.currentTarget);
    if (ok) {
      if (inp) inp.value = "";
      allMetas = await discoverAllThirdPartyExtensions(includeSystem);
      renderList();
    }
  });
  wrap.querySelector("#exm_apply_reload")?.addEventListener("click", () => location.reload());
  wrap.querySelector("#exm_inc_sys")?.addEventListener("change", async (e) => {
    includeSystem = Boolean(e.target.checked);
    allMetas = await discoverAllThirdPartyExtensions(includeSystem);
    renderList();
  });

  wrap.querySelector("#exm_check_updates")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const targets = allMetas.filter((m) => m.type !== "system");
    if (targets.length === 0) return;
    btn.disabled = true;
    let done = 0;
    let idx = 0;
    const worker = async () => {
      while (idx < targets.length) {
        const cur = targets[idx++];
        try {
          await checkSingleExtensionVersion(cur);
        } catch {
          cur.hasUpdate = false;
        } finally {
          done++;
          btn.textContent = `⏳ ${done}/${targets.length}`;
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(6, targets.length) }, worker));
      const found = targets.filter((m) => m.hasUpdate).length;
      const failed = targets.filter((m) => m.checkFailed).length;
      const failNote = failed > 0 ? ` (${failed}개는 응답 없음/수동 확장)` : "";
      if (found === 0) {
        toastr?.info?.(`모든 확장이 최신 버전이에요!${failNote}`, "📦 확장 매니저");
      } else {
        toastr?.success?.(`${found}개 확장에 새 업데이트가 있어요!${failNote}`, "📦 확장 매니저");
      }
      renderList();
    } finally {
      btn.textContent = "🔍 업데이트 확인";
      btn.disabled = false;
    }
  });

  wrap.querySelector("#exm_batch_update")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const targets = allMetas.filter((m) => m.hasUpdate);
    if (targets.length === 0) return;
    btn.disabled = true;
    let done = 0;
    for (const m of targets) {
      btn.textContent = `⏳ ${++done}/${targets.length}`;
      const dummy = { textContent: "", disabled: false };
      await updateSingleExtension(m, dummy);
    }
    btn.textContent = "🚀 일괄 업데이트";
    btn.disabled = false;
    renderList();
  });

  wrap.querySelector("#exm_ai_batch")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const trulyEmpty = allMetas.filter(
      (m) => m.type !== "system" && !s.notes?.[m.name]?.summary && !m.rawDesc
    );
    const unsummarizedAll = allMetas.filter(
      (m) => m.type !== "system" && !s.notes?.[m.name]?.summary
    );

    let targets = trulyEmpty;
    if (targets.length === 0) {
      if (unsummarizedAll.length === 0) {
        toastr?.info?.("모든 확장에 이미 설명이 있어요!", "📦 확장 매니저");
        return;
      }
      const okAll = await callGenericPopup(
        `설명이 아예 비어있는 확장은 없어요!\n아직 AI 요약하지 않은 ${unsummarizedAll.length}개 확장을 한국어 1줄로 깔끔하게 요약할까요?`,
        POPUP_TYPE.CONFIRM,
        "",
        { okButton: "요약하기", cancelButton: "취소" }
      );
      if (!okAll) return;
      targets = unsummarizedAll;
    } else {
      const okEmpty = await callGenericPopup(
        `설명이 비어있는 ${targets.length}개 확장만 AI로 동시에 한 줄 요약할까요?`,
        POPUP_TYPE.CONFIRM,
        "",
        { okButton: "요약하기", cancelButton: "취소" }
      );
      if (!okEmpty) return;
    }
    btn.disabled = true;
    let done = 0;
    let stopped = false;
    const concurrency = 5;
    let idx = 0;

    const worker = async () => {
      while (!stopped && idx < targets.length) {
        const cur = targets[idx++];
        try {
          s.notes[cur.name] = await summarizeExtensionWithAI(cur);
          saveSettings();
        } catch (err) {
          stopped = true;
          toastr?.error?.(err?.message || "중단됨", "📦 확장 매니저");
          break;
        }
        done++;
        btn.textContent = `⏳ ${done}/${targets.length}`;
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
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
  renderList();

  // 백그라운드에서 용량/줄 수 조용히 측정 후 한 번만 표시 갱신
  Promise.all(allMetas.map((m) => measureExtensionCodeSize(m))).then(() => {
    if (wrap.isConnected) renderList();
  });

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
  item.innerHTML = `<div style="width:1.25em; text-align:center;">📦</div><span>확장 매니저</span>`;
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
