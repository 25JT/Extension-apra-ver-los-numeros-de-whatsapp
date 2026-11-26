/*
 * WhatsApp Group Extractor - Content Script
 * Estrategia híbrida:
 *   1. Lectura local (solo lectura) de la caché IndexedDB de WhatsApp Web (`model-storage`),
 *      sin endpoints privados ni automatización de mensajes.
 *   2. Respaldo y enriquecimiento mediante el DOM visible de WhatsApp Web.
 */
(() => {
  if (window.__waGroupExtractorLoaded) return;
  window.__waGroupExtractorLoaded = true;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();

  // =========================================================================
  // 1. UTILIDADES DE TELÉFONO / JID
  // =========================================================================

  function extractJid(val) {
    if (!val) return "";
    if (typeof val === "string") return val.trim();
    if (typeof val === "object") {
      if (typeof val._serialized === "string") return val._serialized.trim();
      if (val.user && val.server) return `${val.user}@${val.server}`;
      if (typeof val.id === "string") return val.id.trim();
      if (val.id && typeof val.id === "object") return extractJid(val.id);
    }
    return "";
  }

  function cleanDigits(str) {
    return (str || "").replace(/\D/g, "");
  }

  function formatPhone(raw) {
    if (!raw) return "";
    const str = String(raw).trim();
    if (str.includes("@g.us") || str.includes("@broadcast") || str.includes("@newsletter")) return "";
    if (str.includes("@lid")) return "";
    const beforeAt = str.includes("@") ? str.split("@")[0] : str;
    const digits = cleanDigits(beforeAt);
    if (digits.length < 7 || digits.length > 15) return "";
    return `+${digits}`;
  }

  function extractPhoneFromText(text) {
    if (!text) return "";
    // Busca números internacionales con + o secuencias largas de dígitos (evita horas como 10:30)
    const plusMatch = text.match(/\+\s?\d[\d\s().-]{6,18}\d/);
    if (plusMatch) {
      const formatted = formatPhone(plusMatch[0]);
      if (formatted) return formatted;
    }
    const plainMatch = text.match(/\b\d{10,15}\b/);
    if (plainMatch) {
      const formatted = formatPhone(plainMatch[0]);
      if (formatted) return formatted;
    }
    return "";
  }

  // =========================================================================
  // 2. LECTURA LOCAL DE INDEXEDDB (`model-storage`) — SOLO LECTURA
  // =========================================================================

  function openExistingDB(name) {
    return new Promise((resolve, reject) => {
      try {
        const req = indexedDB.open(name);
        let created = false;
        req.onupgradeneeded = () => {
          // Si se disparó onupgradeneeded, la BD no existía; abortamos para no crear nada.
          created = true;
          try { req.transaction.abort(); } catch (_) {}
        };
        req.onsuccess = () => {
          if (created) {
            try { req.result.close(); } catch (_) {}
            resolve(null);
            return;
          }
          resolve(req.result);
        };
        req.onerror = () => resolve(null);
      } catch (err) {
        reject(err);
      }
    });
  }

  function readAllFromStore(db, storeName) {
    return new Promise((resolve) => {
      if (!db || !db.objectStoreNames.contains(storeName)) {
        resolve([]);
        return;
      }
      try {
        const tx = db.transaction(storeName, "readonly");
        const store = tx.objectStore(storeName);
        const req = store.getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve([]);
      } catch (_) {
        resolve([]);
      }
    });
  }

  function readAllWithKeysFromStore(db, storeName) {
    return new Promise((resolve) => {
      if (!db || !db.objectStoreNames.contains(storeName)) {
        resolve([]);
        return;
      }
      try {
        const tx = db.transaction(storeName, "readonly");
        const store = tx.objectStore(storeName);
        const out = [];
        const req = store.openCursor();
        req.onsuccess = (e) => {
          const cursor = e.target.result;
          if (cursor) {
            out.push({ key: cursor.key, value: cursor.value });
            cursor.continue();
          } else {
            resolve(out);
          }
        };
        req.onerror = () => resolve([]);
      } catch (_) {
        resolve([]);
      }
    });
  }

  async function findModelStorageDB() {
    let dbName = "model-storage";
    if (typeof indexedDB.databases === "function") {
      try {
        const dbs = await indexedDB.databases();
        const found = dbs.find((d) => d.name === "model-storage")
          || dbs.find((d) => d.name && d.name.toLowerCase().includes("model-storage"));
        if (!found) return null;
        dbName = found.name;
      } catch (_) {
        // Fallback: intentar abrir model-storage solo si existe
      }
    }
    return openExistingDB(dbName);
  }

  async function collectAllLidEntries(primaryDb) {
    const entries = [];
    const seenStores = new Set();

    const scanDb = async (db, dbName) => {
      if (!db) return;
      const storeNames = [...db.objectStoreNames];
      const lidStores = storeNames.filter((s) => {
        const lower = s.toLowerCase();
        return lower.includes("lid") || lower.includes("pn-mapping") || lower.includes("pn_mapping");
      });
      for (const storeName of lidStores) {
        const key = `${dbName}:${storeName}`;
        if (seenStores.has(key)) continue;
        seenStores.add(key);
        const rows = await readAllWithKeysFromStore(db, storeName);
        for (const row of rows) {
          entries.push({ dbName, storeName, key: row.key, value: row.value });
        }
      }
    };

    if (primaryDb) {
      await scanDb(primaryDb, primaryDb.name || "model-storage");
    }

    if (typeof indexedDB.databases === "function") {
      try {
        const dbs = await indexedDB.databases();
        for (const info of dbs) {
          if (!info?.name || info.name === primaryDb?.name) continue;
          const lower = info.name.toLowerCase();
          if (!/(wawc|signal|model|whatsapp|lid|store)/i.test(lower)) continue;
          const otherDb = await openExistingDB(info.name);
          if (!otherDb) continue;
          try {
            await scanDb(otherDb, info.name);
          } finally {
            try { otherDb.close(); } catch (_) {}
          }
        }
      } catch (_) {}
    }

    return { entries, stores: [...seenStores] };
  }

  function buildLidToPhoneMap(lidEntries, contacts, chats = [], metas = [], participantRows = []) {
    const map = new Map();

    const registerPair = (lidRaw, pnRaw) => {
      const lid = extractJid(lidRaw) || (typeof lidRaw === "number" ? String(lidRaw) : "");
      const pn = formatPhone(extractJid(pnRaw) || pnRaw);
      if (!lid || !pn) return;
      const bareLid = lid.split("@")[0].replace(/\D/g, "") || lid.split("@")[0];
      if (!bareLid) return;
      // Evita registrar si accidentalmente ambos lados son idénticos al número
      map.set(lid, pn);
      map.set(bareLid, pn);
      map.set(`${bareLid}@lid`, pn);
    };

    for (const entry of lidEntries) {
      const storeLower = (entry.storeName || "").toLowerCase();
      const k = typeof entry.key === "string" || typeof entry.key === "number" ? String(entry.key) : "";
      const v = entry.value;
      if (v === null || v === undefined) continue;

      if (typeof v === "string" || typeof v === "number") {
        const vStr = String(v);
        if (k.includes("@lid") || vStr.includes("@c.us") || vStr.includes("@s.whatsapp.net")) {
          registerPair(k, vStr);
        } else if (vStr.includes("@lid") || k.includes("@c.us") || k.includes("@s.whatsapp.net")) {
          registerPair(vStr, k);
        } else if (storeLower.startsWith("pn") || storeLower.includes("pn-to-lid") || storeLower.includes("pn_to_lid")) {
          registerPair(vStr, k);
        } else {
          // Por defecto en tiendas tipo lid-pn-mapping: key = lid, value = pn
          registerPair(k, vStr);
        }
        continue;
      }

      if (typeof v === "object") {
        const idStr = extractJid(v.id);
        const explicitLid = extractJid(v.lid || v.lidJid || v.lidUser || "");
        const explicitPn = extractJid(v.phoneNumber || v.pn || v.pnJid || v.pnUser || v.phone || v.jid || "");

        if (explicitLid && explicitPn) {
          registerPair(explicitLid, explicitPn);
          continue;
        }
        if (explicitPn && (idStr || k)) {
          // Ej. { id: "123456789012345", pn: "573001234567" } sin sufijo @lid
          registerPair(idStr || k, explicitPn);
          continue;
        }
        if (explicitLid && (idStr || k)) {
          // Ej. { id: "573001234567", lid: "123456789012345" }
          registerPair(explicitLid, idStr || k);
          continue;
        }
        if (idStr.includes("@lid") && v.value) {
          registerPair(idStr, v.value);
        } else if (k.includes("@lid") && v.value) {
          registerPair(k, v.value);
        }
      }
    }

    for (const c of contacts) {
      const cid = extractJid(c.id);
      const cLid = extractJid(c.lid || c.lidJid || "");
      const cPn = extractJid(c.phoneNumber || c.pn || c.pnJid || "");
      if (cid.includes("@lid")) {
        const pn = formatPhone(cPn || c.jid || "");
        if (pn) registerPair(cid, pn);
      }
      if (cLid) {
        const pn = formatPhone(cPn || cid);
        if (pn) registerPair(cLid, pn);
      }
    }

    for (const ch of chats) {
      const chId = extractJid(ch.id);
      const chLid = extractJid(ch.lid || ch.lidJid || "");
      const chPn = extractJid(ch.phoneNumber || ch.pn || ch.pnJid || "");
      if (chId.includes("@lid") && chPn) registerPair(chId, chPn);
      if (chLid && (chPn || chId)) registerPair(chLid, chPn || chId);
    }

    // Si un participante aparece con lid + phoneNumber en cualquier grupo, reutilizar ese mapeo en todos los grupos
    for (const m of metas) {
      if (!Array.isArray(m?.participants)) continue;
      for (const p of m.participants) {
        const pid = extractJid(p?.id || p?.jid);
        const ppn = extractJid(p?.phoneNumber || p?.pn || p?.pnJid || "");
        if (pid.includes("@lid") && ppn) registerPair(pid, ppn);
      }
    }
    for (const pr of participantRows) {
      if (!Array.isArray(pr?.participants)) continue;
      for (const p of pr.participants) {
        const pid = extractJid(p?.id || p?.jid);
        const ppn = extractJid(p?.phoneNumber || p?.pn || p?.pnJid || "");
        if (pid.includes("@lid") && ppn) registerPair(pid, ppn);
      }
    }

    return map;
  }

  function normalizeParticipantsList(meta, participantRecord) {
    const list = [];
    const seen = new Set();

    const addParticipant = (p, roleHint) => {
      if (!p) return;
      if (typeof p === "string") {
        const id = p.trim();
        if (!id || seen.has(id)) return;
        seen.add(id);
        list.push({ id, phoneNumber: "", isAdmin: roleHint === "admin", isSuperAdmin: roleHint === "superadmin" });
        return;
      }
      const id = extractJid(p.id || p.jid || p);
      if (!id || seen.has(id)) return;
      seen.add(id);
      list.push({
        id,
        phoneNumber: extractJid(p.phoneNumber || p.pn || ""),
        isAdmin: Boolean(p.isAdmin || roleHint === "admin"),
        isSuperAdmin: Boolean(p.isSuperAdmin || roleHint === "superadmin")
      });
    };

    if (Array.isArray(meta?.participants)) {
      meta.participants.forEach((p) => addParticipant(p));
    }

    if (participantRecord) {
      const superAdmins = new Set((participantRecord.superAdmins || []).map(extractJid));
      const admins = new Set((participantRecord.admins || []).map(extractJid));
      const rawList = Array.isArray(participantRecord.participants) ? participantRecord.participants : [];
      for (const p of rawList) {
        const id = extractJid(p.id || p);
        const role = superAdmins.has(id) ? "superadmin" : admins.has(id) ? "admin" : "";
        addParticipant(p, role);
      }
    }

    return list;
  }

  async function readIndexedDBSnapshot() {
    const db = await findModelStorageDB();
    if (!db) return null;

    try {
      const storeNames = [...db.objectStoreNames];
      const chatStore = storeNames.find((s) => s === "chat") || "";
      const metaStore = storeNames.find((s) => s === "group-metadata" || s === "groupMetadata") || "";
      const participantStore = storeNames.find((s) => s === "participant" || s === "participants") || "";
      const contactStore = storeNames.find((s) => s === "contact") || "";
      const [chats, metas, participantRows, contacts, lidCollection] = await Promise.all([
        readAllFromStore(db, chatStore),
        readAllFromStore(db, metaStore),
        readAllFromStore(db, participantStore),
        readAllFromStore(db, contactStore),
        collectAllLidEntries(db)
      ]);

      const lidToPhone = buildLidToPhoneMap(lidCollection.entries, contacts, chats, metas, participantRows);
      const lidStats = {
        stores: lidCollection.stores,
        entriesRead: lidCollection.entries.length,
        mappedCount: Math.floor(lidToPhone.size / 3)
      };

      const contactById = new Map();
      for (const c of contacts) {
        const cid = extractJid(c.id);
        if (!cid) continue;
        contactById.set(cid, c);
        const bare = cid.split("@")[0];
        if (bare && !contactById.has(bare)) contactById.set(bare, c);
      }

      const participantByGroupId = new Map();
      for (const pr of participantRows) {
        const gid = extractJid(pr.groupId || pr.id);
        if (gid) participantByGroupId.set(gid, pr);
      }

      const metaByGroupId = new Map();
      for (const m of metas) {
        const gid = extractJid(m.id);
        if (gid) metaByGroupId.set(gid, m);
      }

      const chatByGroupId = new Map();
      for (const ch of chats) {
        const cid = extractJid(ch.id);
        if (cid.endsWith("@g.us")) {
          chatByGroupId.set(cid, ch);
        }
      }

      const allGroupIds = new Set([...chatByGroupId.keys(), ...metaByGroupId.keys()]);
      const groups = [];

      for (const gid of allGroupIds) {
        const ch = chatByGroupId.get(gid);
        const meta = metaByGroupId.get(gid);
        const pr = participantByGroupId.get(gid);

        const name = norm(ch?.name || meta?.subject || ch?.formattedTitle || "");
        if (!name) continue;

        const participants = normalizeParticipantsList(meta, pr);
        const memberCount = participants.length || Number(meta?.size || 0);
        const lastActivity = Number(ch?.t || meta?.creation || 0);

        groups.push({
          id: gid,
          name,
          description: norm(meta?.desc || ""),
          memberCount,
          lastActivity,
          archived: Boolean(ch?.archive),
          source: "cache",
          participants
        });
      }

      groups.sort((a, b) => (b.lastActivity - a.lastActivity) || a.name.localeCompare(b.name, "es"));

      return { groups, contactById, lidToPhone, lidStats };
    } finally {
      try { db.close(); } catch (_) {}
    }
  }

  function resolveParticipantFromCache(p, groupName, contactById, lidToPhone) {
    const jid = extractJid(p.id);
    const bare = jid.split("@")[0];
    const isLid = jid.includes("@lid");
    let contact = contactById.get(jid) || contactById.get(bare) || null;

    const contactLid = extractJid(contact?.lid || contact?.lidJid || "");
    const resolvedViaLid = lidToPhone.get(jid)
      || lidToPhone.get(bare)
      || (contactLid ? (lidToPhone.get(contactLid) || lidToPhone.get(contactLid.split("@")[0])) : "")
      || "";

    let phone = formatPhone(p.phoneNumber)
      || formatPhone(jid)
      || formatPhone(contact?.phoneNumber || contact?.pn || contact?.pnJid)
      || resolvedViaLid
      || "";

    // Si se resolvió el teléfono desde @lid, buscar también el contacto por su número @c.us para obtener nombre guardado
    if (phone) {
      const pnDigits = cleanDigits(phone);
      const pnContact = contactById.get(`${pnDigits}@c.us`) || contactById.get(pnDigits) || null;
      if (pnContact && (!contact || (!contact.name && pnContact.name))) {
        contact = pnContact;
      }
    }

    const savedName = norm(contact?.name || contact?.verifiedName || contact?.shortName || "");
    const pushName = norm(contact?.pushname || "");
    const displayName = savedName || pushName || (phone ? "Sin nombre guardado" : "Miembro sin nombre");
    const alias = savedName && pushName && savedName.toLowerCase() !== pushName.toLowerCase() ? pushName : "";

    let role = "Miembro";
    if (p.isSuperAdmin) role = "Super Admin";
    else if (p.isAdmin) role = "Admin";

    let detail = "";
    if (phone) {
      if (isLid && resolvedViaLid) {
        detail = savedName ? "Resuelto desde mapeo local (@lid · guardado)" : "Resuelto desde mapeo local (@lid)";
      } else {
        detail = savedName ? "Contacto guardado" : "Número extraído";
      }
    } else {
      detail = "Sin número disponible en WhatsApp Web (privacidad @lid)";
    }

    return {
      jid,
      isLid,
      name: displayName,
      alias,
      phone,
      group: groupName,
      role,
      detail,
      key: phone || jid || `${groupName}:${displayName}`
    };
  }

  async function enrichUnresolvedLids(groupName, contacts, groupId) {
    const unresolved = contacts.filter((c) => !c.phone && c.isLid);
    if (!unresolved.length) return { contacts, resolvedCount: 0, domChecked: false };

    // Abrir solo este grupo en DOM para que WhatsApp Web sincronice mapeos locales y leer filas visibles
    const domRes = await collectGroupFromDOM(groupName);
    let resolvedCount = 0;

    // 1) Releer caché local por si abrir el grupo sincronizó nuevos mapeos lid <-> pn
    let refreshed = null;
    try {
      refreshed = await readIndexedDBSnapshot();
    } catch (_) {
      refreshed = null;
    }

    if (refreshed?.lidToPhone) {
      for (const c of unresolved) {
        if (c.phone) continue;
        const bare = (c.jid || "").split("@")[0];
        const mapped = refreshed.lidToPhone.get(c.jid) || refreshed.lidToPhone.get(bare) || "";
        if (mapped) {
          c.phone = mapped;
          c.key = mapped;
          c.detail = "Resuelto desde mapeo local tras abrir grupo (@lid)";
          resolvedCount++;
        }
      }
    }

    // 2) Para los que aún no tengan número, cruzar con filas del DOM del mismo grupo solo si el nombre es único
    const domWithPhone = (domRes.contacts || []).filter((d) => Boolean(d.phone));
    if (domWithPhone.length) {
      const byName = new Map();
      for (const d of domWithPhone) {
        const candidates = [d.name, d.alias].map((x) => norm(x).toLowerCase()).filter((x) => x && x !== "sin nombre");
        for (const cand of candidates) {
          if (!byName.has(cand)) byName.set(cand, []);
          byName.get(cand).push(d);
        }
      }

      for (const c of unresolved) {
        if (c.phone) continue;
        const names = [c.name, c.alias].map((x) => norm(x).toLowerCase()).filter((x) => x && !x.startsWith("miembro sin nombre"));
        for (const n of names) {
          const matches = byName.get(n) || [];
          const uniquePhones = [...new Set(matches.map((m) => m.phone))];
          if (uniquePhones.length === 1) {
            c.phone = uniquePhones[0];
            c.key = uniquePhones[0];
            c.detail = "Resuelto desde interfaz del grupo (@lid)";
            resolvedCount++;
            break;
          }
        }
      }
    }

    return { contacts, resolvedCount, domChecked: true };
  }

  // =========================================================================
  // 3. ESCANEO Y EXTRACCIÓN POR DOM (RESPALDO / ENRIQUECIMIENTO)
  // =========================================================================

  function getChatPane() {
    return document.querySelector("#pane-side");
  }

  function getChatRows() {
    const pane = getChatPane();
    if (!pane) return [];
    return [...pane.querySelectorAll('[role="listitem"], [role="row"]')];
  }

  function simulateClick(el) {
    if (!el) return;
    try { el.scrollIntoView({ block: "center" }); } catch (_) {}
    const opts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.dispatchEvent(new MouseEvent("click", opts));
  }

  function findGroupsFilterButton() {
    const side = document.querySelector("#side") || document;
    const candidates = [...side.querySelectorAll('button, [role="tab"], [role="button"]')];
    return candidates.find((el) => {
      const text = norm(el.innerText).toLowerCase();
      const aria = norm(el.getAttribute("aria-label")).toLowerCase();
      return text === "grupos" || text === "groups" || aria === "grupos" || aria === "groups";
    }) || null;
  }

  function isButtonActive(btn) {
    if (!btn) return false;
    return btn.getAttribute("aria-selected") === "true"
      || btn.getAttribute("aria-pressed") === "true"
      || btn.dataset?.active === "true";
  }

  function extractRowName(row) {
    const titleEl = row.querySelector('span[title][dir="auto"], span[title]');
    const title = norm(titleEl?.getAttribute("title"));
    if (title) return title;

    const aria = norm(row.getAttribute("aria-label"));
    if (aria) return norm(aria.split(",")[0]);

    const firstLine = norm((row.innerText || "").split("\n")[0]);
    return firstLine;
  }

  function rowLooksLikeGroup(row, filterActive) {
    if (filterActive) return true;
    const label = norm(row.getAttribute("aria-label"));
    const text = norm(row.innerText);

    if (row.querySelector('[data-icon*="default-group"], [data-icon*="group"], [data-icon*="community"]')) {
      return true;
    }
    if (/grupo|group|participantes|participants|miembros|members/i.test(label)) {
      return true;
    }
    // En la vista previa de grupos suele aparecer "Nombre: mensaje" o "~ Nombre: mensaje"
    const lines = (row.innerText || "").split("\n").map(norm).filter(Boolean);
    const preview = lines.slice(1).join(" ");
    if (/(?:^|\s)~?\s*[^:\n]{1,35}:\s+\S/.test(preview)) {
      return true;
    }
    return false;
  }

  async function detectGroupsFromDOM() {
    const pane = getChatPane();
    if (!pane) {
      return { groups: [], diagnostics: "No se encontró la lista de chats (#pane-side). Verifica que iniciaste sesión en WhatsApp Web." };
    }

    const filterBtn = findGroupsFilterButton();
    let filterActive = isButtonActive(filterBtn);
    if (filterBtn && !filterActive) {
      simulateClick(filterBtn);
      await sleep(450);
      filterActive = true;
    }

    const foundMap = new Map();
    const fallbackAll = new Map();
    const initialScrollTop = pane.scrollTop;
    pane.scrollTop = 0;
    await sleep(150);

    let unchanged = 0;
    let lastTop = -1;
    for (let step = 0; step < 18 && unchanged < 2; step++) {
      for (const row of getChatRows()) {
        const name = extractRowName(row);
        if (!name) continue;
        if (!fallbackAll.has(name)) {
          fallbackAll.set(name, { id: "", name, description: "", memberCount: 0, source: "dom" });
        }
        if (rowLooksLikeGroup(row, filterActive) && !foundMap.has(name)) {
          foundMap.set(name, { id: "", name, description: "", memberCount: 0, source: "dom" });
        }
      }

      const before = pane.scrollTop;
      pane.scrollTop = Math.min(pane.scrollTop + Math.max(400, pane.clientHeight * 0.85), pane.scrollHeight);
      await sleep(220);
      if (pane.scrollTop === before || pane.scrollTop === lastTop) unchanged++;
      else unchanged = 0;
      lastTop = pane.scrollTop;
    }

    pane.scrollTop = initialScrollTop;

    if (foundMap.size > 0) {
      return { groups: [...foundMap.values()], diagnostics: "" };
    }
    if (fallbackAll.size > 0) {
      return {
        groups: [...fallbackAll.values()],
        diagnostics: "No se pudo distinguir automáticamente entre chats y grupos; se muestran los chats visibles."
      };
    }
    return {
      groups: [],
      diagnostics: "Se encontró el panel de chats, pero no había conversaciones cargadas."
    };
  }

  async function clickGroupInDOM(groupName) {
    const pane = getChatPane();
    if (!pane) return false;

    const findMatchingRow = () => getChatRows().find((r) => extractRowName(r) === groupName);

    let row = findMatchingRow();
    if (!row) {
      pane.scrollTop = 0;
      await sleep(150);
      let unchanged = 0;
      for (let step = 0; step < 30 && unchanged < 2; step++) {
        row = findMatchingRow();
        if (row) break;
        const before = pane.scrollTop;
        pane.scrollTop = Math.min(pane.scrollTop + Math.max(350, pane.clientHeight * 0.8), pane.scrollHeight);
        await sleep(180);
        if (pane.scrollTop === before) unchanged++;
      }
    }

    if (!row) return false;
    const clickable = row.querySelector('[role="gridcell"], [tabindex]') || row;
    simulateClick(clickable);
    return true;
  }

  function openGroupInfoInDOM() {
    const header = document.querySelector("#main header");
    if (!header) return false;
    const candidates = [
      header.querySelector('[role="button"][title]'),
      header.querySelector('span[title]'),
      header.querySelector('[role="button"]'),
      header.querySelector("img")
    ].filter(Boolean);
    simulateClick(candidates[0] || header);
    return true;
  }

  function findGroupInfoContainer() {
    const modal = document.querySelector('[role="dialog"], [data-animate-modal-popup="true"]');
    if (modal) return modal;

    // Panel derecho de información del grupo (drawer lateral)
    const sections = [...document.querySelectorAll("section, div")].filter((el) => {
      if (el.id === "main" || el.id === "side" || el.id === "pane-side") return false;
      const rect = el.getBoundingClientRect();
      if (rect.width < 240 || rect.height < 300 || rect.left < window.innerWidth * 0.45) return false;
      const text = norm(el.innerText).slice(0, 600);
      return /info\.?\s*del\s*grupo|group\s*info|miembros|participantes|members|participants/i.test(text);
    });
    // Preferir el contenedor más específico (más pequeño que contenga el panel completo)
    sections.sort((a, b) => (a.offsetWidth * a.offsetHeight) - (b.offsetWidth * b.offsetHeight));
    return sections[0] || null;
  }

  function extractParticipantFromDOMRow(row, groupName) {
    const rawLines = (row.innerText || "").split("\n").map(norm).filter(Boolean);
    if (!rawLines.length) return null;

    const fullText = rawLines.join(" ");
    // Ignorar filas de acción del panel (ej. "Añadir miembro", "Enlace de invitación", "Buscar")
    if (/^(añadir|agregar|add|invitar|invite|enlace|link|buscar|search|ver todos|view all|salir|exit|reportar|report)/i.test(rawLines[0])) {
      return null;
    }

    const spans = [...row.querySelectorAll('span[title], span[dir="auto"]')];
    const phoneSource = [
      row.getAttribute("title"),
      ...spans.map((s) => s.getAttribute("title")),
      fullText
    ].filter(Boolean).join(" ");

    const phone = extractPhoneFromText(phoneSource);
    const isAdmin = /admin\.?\s*del\s*grupo|group\s*admin|\badmin\b/i.test(fullText);

    let pushName = "";
    let name = "";
    for (const line of rawLines) {
      if (/^~\s*/.test(line)) {
        pushName = norm(line.replace(/^~\s*/, ""));
        continue;
      }
      if (/^(admin\.?\s*del\s*grupo|group\s*admin|admin)$/i.test(line)) continue;
      if (phone && formatPhone(line) === phone) continue;
      if (!name) name = line;
    }

    if (!name && pushName) name = pushName;
    if (!name && !phone) return null;

    const alias = name && pushName && name.toLowerCase() !== pushName.toLowerCase() ? pushName : "";
    const detail = phone ? "Número extraído (DOM)" : "Sin número visible en DOM (contacto guardado / Tú)";

    return {
      name: name || "Sin nombre",
      alias,
      phone,
      group: groupName,
      role: isAdmin ? "Admin" : "Miembro",
      detail,
      key: phone || `dom:${groupName}:${name}`
    };
  }

  async function collectGroupFromDOM(groupName) {
    const clicked = await clickGroupInDOM(groupName);
    if (!clicked) {
      return { group: groupName, contacts: [], source: "dom", error: "No se encontró el grupo en la lista visible." };
    }
    await sleep(800);

    if (!openGroupInfoInDOM()) {
      return { group: groupName, contacts: [], source: "dom", error: "No se pudo abrir la información del grupo (#main header)." };
    }
    await sleep(700);

    let container = findGroupInfoContainer();
    if (!container) {
      return { group: groupName, contacts: [], source: "dom", error: "No se detectó el panel de información del grupo." };
    }

    // Si existe botón "Ver todos (X más)" / "View all", abrir modal completo
    const moreBtn = [...container.querySelectorAll('button, [role="button"], span, div')].find((el) => {
      const t = norm(el.innerText);
      return t.length < 40 && /^(ver todos|view all|ver \d+ más|view \d+ more)/i.test(t);
    });
    if (moreBtn) {
      simulateClick(moreBtn);
      await sleep(600);
      const modal = document.querySelector('[role="dialog"], [data-animate-modal-popup="true"]');
      if (modal) container = modal;
    }

    const contacts = new Map();
    const scrollers = [...container.querySelectorAll("*")].filter((el) => el.scrollHeight > el.clientHeight + 25);
    const scroller = scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight)[0] || container;

    let previous = -1;
    let unchanged = 0;
    for (let step = 0; step < 50 && unchanged < 3; step++) {
      const rows = [...container.querySelectorAll('[role="listitem"], [role="row"], [role="button"]')];
      for (const row of rows) {
        const item = extractParticipantFromDOMRow(row, groupName);
        if (item) {
          const existing = contacts.get(item.key);
          if (!existing || (!existing.phone && item.phone)) {
            contacts.set(item.key, item);
          }
        }
      }

      const before = scroller.scrollTop;
      scroller.scrollTop = Math.min(scroller.scrollTop + Math.max(260, scroller.clientHeight * 0.8), scroller.scrollHeight);
      await sleep(240);
      if (scroller.scrollTop === before || scroller.scrollTop === previous) unchanged++;
      else unchanged = 0;
      previous = scroller.scrollTop;
    }

    // Cerrar modal o panel lateral
    const closeBtn = [...container.querySelectorAll('button, [role="button"]')].find((el) =>
      /cerrar|close/i.test(el.getAttribute("aria-label") || "")
    );
    if (closeBtn) simulateClick(closeBtn);
    else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await sleep(250);

    return { group: groupName, contacts: [...contacts.values()], source: "dom" };
  }

  // =========================================================================
  // 4. ESCANEO UNIFICADO Y EXPORTACIÓN A EXCEL
  // =========================================================================

  async function scanGroups() {
    // 1) Intentar lectura local desde IndexedDB (instantánea y con conteo de miembros)
    let snapshot = null;
    try {
      snapshot = await readIndexedDBSnapshot();
    } catch (_) {
      snapshot = null;
    }

    if (snapshot && snapshot.groups.length > 0) {
      const groups = snapshot.groups.map((g) => ({
        id: g.id,
        name: g.name,
        description: g.description,
        memberCount: g.memberCount,
        archived: g.archived,
        source: "cache"
      }));
      return {
        groups,
        source: "cache",
        note: `${groups.length} grupos detectados desde tu sesión de WhatsApp Web.`
      };
    }

    // 2) Respaldo mediante DOM visible
    const domResult = await detectGroupsFromDOM();
    if (domResult.groups.length > 0) {
      return {
        groups: domResult.groups,
        source: "dom",
        note: domResult.diagnostics || `${domResult.groups.length} grupos detectados en la lista de chats.`
      };
    }

    return {
      groups: [],
      source: "none",
      note: domResult.diagnostics || "No se detectaron grupos. Asegúrate de haber iniciado sesión en WhatsApp Web y espera a que carguen tus chats."
    };
  }

  function makeUniqueSheetName(baseName, usedNames) {
    let cleaned = (baseName || "Grupo")
      .replace(/[\\/?*[\]:]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) cleaned = "Grupo";

    let candidate = cleaned.slice(0, 31);
    let counter = 2;
    while (usedNames.has(candidate.toLowerCase())) {
      const suffix = ` (${counter})`;
      candidate = `${cleaned.slice(0, 31 - suffix.length)}${suffix}`;
      counter++;
    }
    usedNames.add(candidate.toLowerCase());
    return candidate;
  }

  function autoFitColumns(rows) {
    if (!rows.length) return [];
    const keys = Object.keys(rows[0]);
    return keys.map((key) => {
      const maxLen = Math.max(
        key.length,
        ...rows.map((r) => String(r[key] || "").length)
      );
      return { wch: Math.min(Math.max(maxLen + 3, 12), 48) };
    });
  }

  async function exportGroups(selectedGroups, options = {}) {
    if (typeof XLSX === "undefined") {
      throw new Error("No se cargó SheetJS (XLSX). Ejecuta pnpm install y pnpm run prepare:vendor.");
    }

    const dedupe = options.dedupe !== false;
    const includeWithoutPhone = options.includeWithoutPhone !== false;
    const resolveHiddenLids = options.resolveHiddenLids !== false;

    let snapshot = null;
    try {
      snapshot = await readIndexedDBSnapshot();
    } catch (_) {
      snapshot = null;
    }

    const cacheById = new Map();
    const cacheByName = new Map();
    if (snapshot) {
      for (const g of snapshot.groups) {
        if (g.id) cacheById.set(g.id, g);
        if (!cacheByName.has(g.name)) cacheByName.set(g.name, g);
      }
    }

    const results = [];
    let lidResolvedExtra = 0;

    for (const sel of selectedGroups) {
      const cachedGroup = (sel.id && cacheById.get(sel.id)) || cacheByName.get(sel.name) || null;

      if (cachedGroup && cachedGroup.participants.length > 0) {
        let contacts = cachedGroup.participants.map((p) =>
          resolveParticipantFromCache(p, cachedGroup.name, snapshot.contactById, snapshot.lidToPhone)
        );
        let source = "cache";

        if (resolveHiddenLids && contacts.some((c) => !c.phone && c.isLid)) {
          const enriched = await enrichUnresolvedLids(cachedGroup.name, contacts, cachedGroup.id);
          contacts = enriched.contacts;
          lidResolvedExtra += enriched.resolvedCount;
          if (enriched.domChecked) source = "cache+lid";
        }

        if (!includeWithoutPhone) {
          contacts = contacts.filter((c) => Boolean(c.phone));
        }
        results.push({
          group: cachedGroup.name,
          description: cachedGroup.description || "",
          contacts,
          source,
          error: ""
        });
        continue;
      }

      // Si el grupo no tenía participantes en caché, lo abrimos en DOM
      const domRes = await collectGroupFromDOM(sel.name);
      // Reintentar caché por si abrir el grupo sincronizó sus metadatos
      let finalContacts = domRes.contacts || [];
      let source = "dom";
      let description = sel.description || "";
      let error = domRes.error || "";

      if (sel.id) {
        try {
          const refreshed = await readIndexedDBSnapshot();
          const refreshedGroup = refreshed?.groups.find((g) => g.id === sel.id);
          if (refreshedGroup && refreshedGroup.participants.length > finalContacts.length) {
            finalContacts = refreshedGroup.participants.map((p) =>
              resolveParticipantFromCache(p, refreshedGroup.name, refreshed.contactById, refreshed.lidToPhone)
            );
            description = refreshedGroup.description || description;
            source = "cache+dom";
            error = "";
          }
        } catch (_) {}
      }

      if (!includeWithoutPhone) {
        finalContacts = finalContacts.filter((c) => Boolean(c.phone));
      }

      results.push({
        group: sel.name,
        description,
        contacts: finalContacts,
        source,
        error
      });
    }

    // Consolidación para hoja "Todos"
    const allContacts = results.flatMap((r) => r.contacts);
    const generalRows = [];

    if (dedupe) {
      const byKey = new Map();
      for (const c of allContacts) {
        const dedupeKey = c.phone || c.key;
        if (byKey.has(dedupeKey)) {
          const existing = byKey.get(dedupeKey);
          const groupSet = new Set([...existing.groups, c.group]);
          existing.groups = [...groupSet];
          if (existing.name.startsWith("Sin nombre") && !c.name.startsWith("Sin nombre")) {
            existing.name = c.name;
          }
          if (!existing.alias && c.alias) existing.alias = c.alias;
          if (existing.role === "Miembro" && c.role !== "Miembro") existing.role = c.role;
        } else {
          byKey.set(dedupeKey, { ...c, groups: [c.group] });
        }
      }
      for (const item of byKey.values()) {
        generalRows.push({
          Telefono: item.phone || "",
          Nombre: item.name,
          Alias_WhatsApp: item.alias || "",
          Grupo: item.groups.join(" | "),
          Cantidad_Grupos: item.groups.length,
          Rol: item.role,
          Detalle: item.detail
        });
      }
    } else {
      for (const item of allContacts) {
        generalRows.push({
          Telefono: item.phone || "",
          Nombre: item.name,
          Alias_WhatsApp: item.alias || "",
          Grupo: item.group,
          Cantidad_Grupos: 1,
          Rol: item.role,
          Detalle: item.detail
        });
      }
    }

    const wb = XLSX.utils.book_new();
    const usedSheetNames = new Set(["todos", "resumen_grupos", "estado"]);

    const wsGeneral = XLSX.utils.json_to_sheet(
      generalRows.length ? generalRows : [{ Telefono: "", Nombre: "Sin registros", Alias_WhatsApp: "", Grupo: "", Cantidad_Grupos: 0, Rol: "", Detalle: "" }]
    );
    wsGeneral["!cols"] = autoFitColumns(generalRows);
    XLSX.utils.book_append_sheet(wb, wsGeneral, "Todos");

    const summaryRows = results.map((r) => {
      const withPhone = r.contacts.filter((c) => Boolean(c.phone)).length;
      const withoutPhone = r.contacts.length - withPhone;
      return {
        Grupo: r.group,
        Total_Miembros: r.contacts.length,
        Con_Numero: withPhone,
        Sin_Numero: withoutPhone,
        Descripcion: r.description || "",
        Fuente: r.source,
        Estado: r.error || "OK"
      };
    });
    const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
    wsSummary["!cols"] = autoFitColumns(summaryRows);
    XLSX.utils.book_append_sheet(wb, wsSummary, "Resumen_Grupos");

    for (const r of results) {
      const sheetName = makeUniqueSheetName(r.group, usedSheetNames);
      const rows = r.contacts.length
        ? r.contacts.map((c) => ({
            Telefono: c.phone || "",
            Nombre: c.name,
            Alias_WhatsApp: c.alias || "",
            Grupo: c.group,
            Rol: c.role,
            Detalle: c.detail
          }))
        : [{ Telefono: "", Nombre: "Sin participantes extraídos", Alias_WhatsApp: "", Grupo: r.group, Rol: "", Detalle: r.error || "" }];
      const ws = XLSX.utils.json_to_sheet(rows);
      ws["!cols"] = autoFitColumns(rows);
      XLSX.utils.book_append_sheet(wb, ws, sheetName);
    }

    const errors = results.filter((r) => r.error).map((r) => ({ Grupo: r.group, Detalle: r.error }));
    const unresolvedLidsTotal = allContacts.filter((c) => !c.phone && c.isLid).length;
    const lidInfo = snapshot?.lidStats
      ? `Mapeos locales @lid cargados: ${snapshot.lidStats.mappedCount} (tiendas: ${snapshot.lidStats.stores.join(", ") || "ninguna"}). Resueltos extra al abrir grupo: ${lidResolvedExtra}. Pendientes sin número en WhatsApp Web: ${unresolvedLidsTotal}.`
      : `Sin acceso a caché local @lid. Pendientes sin número: ${unresolvedLidsTotal}.`;
    const statusRows = [
      { Grupo: "Diagnóstico @lid", Detalle: lidInfo },
      ...(errors.length ? errors : [{ Grupo: "General", Detalle: "Exportación completada sin errores." }])
    ];
    const wsStatus = XLSX.utils.json_to_sheet(statusRows);
    wsStatus["!cols"] = autoFitColumns(statusRows);
    XLSX.utils.book_append_sheet(wb, wsStatus, "Estado");

    const now = new Date();
    const stamp = `${now.toISOString().slice(0, 10)}_${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
    const filename = `contactos_whatsapp_${stamp}.xlsx`;
    XLSX.writeFile(wb, filename);

    const totalWithPhone = allContacts.filter((c) => Boolean(c.phone)).length;
    return {
      message: `Excel descargado (${filename}). ${totalWithPhone} números de ${allContacts.length} registros en ${results.length} grupo(s).${unresolvedLidsTotal ? ` (${unresolvedLidsTotal} @lid ocultos por privacidad de WhatsApp)` : ""}`
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    (async () => {
      if (message.action === "PING") {
        sendResponse({ ok: true });
      } else if (message.action === "SCAN_GROUPS") {
        sendResponse(await scanGroups());
      } else if (message.action === "EXPORT_GROUPS") {
        if (!Array.isArray(message.groups) || !message.groups.length) {
          throw new Error("Selecciona al menos un grupo.");
        }
        sendResponse(await exportGroups(message.groups, {
          dedupe: message.dedupe !== false,
          includeWithoutPhone: message.includeWithoutPhone !== false,
          resolveHiddenLids: message.resolveHiddenLids !== false
        }));
      }
    })().catch((error) => sendResponse({ error: error.message || String(error), message: error.message || String(error) }));
    return true;
  });
})();
