const $ = (id) => document.getElementById(id);
let groups = [];
let searchQuery = "";

function queryTabs(queryInfo) {
  return new Promise((resolve) => chrome.tabs.query(queryInfo, (tabs) => resolve(tabs || [])));
}

async function findWhatsAppTab() {
  const activeTabs = await queryTabs({ active: true, currentWindow: true });
  const active = activeTabs[0];
  if (active?.id && active.url?.startsWith("https://web.whatsapp.com/")) {
    return active;
  }
  const waTabs = await queryTabs({ url: "https://web.whatsapp.com/*", currentWindow: true });
  if (waTabs.length) return waTabs[0];

  const allWaTabs = await queryTabs({ url: "https://web.whatsapp.com/*" });
  return allWaTabs[0] || null;
}

async function ensureContentScript(tabId) {
  try {
    const ping = await chrome.tabs.sendMessage(tabId, { action: "PING" });
    if (ping?.ok) return;
  } catch (_) {
    // El content script aún no está inyectado en esta pestaña (p. ej. ya estaba abierta antes de cargar la extensión)
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["vendor/xlsx.full.min.js", "src/content.js"]
  });
}

async function send(action, data = {}) {
  const tab = await findWhatsAppTab();
  if (!tab?.id) {
    throw new Error("No se encontró ninguna pestaña abierta de WhatsApp Web (https://web.whatsapp.com/).");
  }
  await ensureContentScript(tab.id);
  const response = await chrome.tabs.sendMessage(tab.id, { action, ...data });
  if (!response) {
    throw new Error("WhatsApp Web no respondió. Recarga la pestaña e intenta de nuevo.");
  }
  if (response.error && !response.groups) {
    throw new Error(response.error);
  }
  return response;
}

function getFilteredGroups() {
  const q = searchQuery.trim().toLowerCase();
  if (!q) return groups;
  return groups.filter((g) => g.name.toLowerCase().includes(q));
}

function setStatus(text, isError = false) {
  const el = $("status");
  el.textContent = text || "";
  el.classList.toggle("error", Boolean(isError));
}

function render() {
  const filtered = getFilteredGroups();
  const selectedCount = groups.filter((g) => g.selected).length;
  const allFilteredSelected = filtered.length > 0 && filtered.every((g) => g.selected);

  $("count").textContent = searchQuery.trim()
    ? `${filtered.length} de ${groups.length} grupos`
    : `${groups.length} grupos detectados`;
  $("selected").textContent = `${selectedCount} seleccionados`;
  $("export").disabled = selectedCount === 0;
  $("toggleAll").disabled = filtered.length === 0;
  $("toggleAll").textContent = allFilteredSelected ? "Limpiar selección" : "Seleccionar todos";

  const container = $("groups");
  container.innerHTML = "";

  if (!groups.length) {
    container.innerHTML = '<p class="empty">No se detectaron grupos. Abre WhatsApp Web, espera a que carguen tus chats y pulsa “Detectar grupos”.</p>';
    return;
  }

  if (!filtered.length) {
    container.innerHTML = '<p class="empty">Ningún grupo coincide con tu búsqueda.</p>';
    return;
  }

  filtered.forEach((g) => {
    const row = document.createElement("label");
    row.className = "group";

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = Boolean(g.selected);
    cb.addEventListener("change", () => {
      g.selected = cb.checked;
      render();
    });

    const info = document.createElement("div");
    info.className = "info";

    const name = document.createElement("span");
    name.className = "name";
    name.textContent = g.name;
    name.title = g.name;
    info.appendChild(name);

    const tag = document.createElement("small");
    tag.className = "badge";
    if (g.memberCount > 0) {
      tag.textContent = `${g.memberCount} miembros`;
    } else {
      tag.textContent = g.archived ? "archivado" : "grupo";
    }

    row.append(cb, info, tag);
    container.appendChild(row);
  });
}

async function runScan() {
  $("scan").disabled = true;
  setStatus("Buscando grupos en tu sesión de WhatsApp Web...");
  try {
    const result = await send("SCAN_GROUPS");
    const prevSelected = new Set(groups.filter((g) => g.selected).map((g) => g.id || g.name));
    groups = (result.groups || []).map((g) => ({
      ...g,
      selected: prevSelected.has(g.id || g.name)
    }));
    setStatus(result.note || `${groups.length} grupos detectados.`);
  } catch (e) {
    setStatus(e.message || "Error al detectar grupos.", true);
  } finally {
    $("scan").disabled = false;
    render();
  }
}

$("scan").addEventListener("click", runScan);

$("search").addEventListener("input", (e) => {
  searchQuery = e.target.value || "";
  render();
});

$("toggleAll").addEventListener("click", () => {
  const filtered = getFilteredGroups();
  const shouldSelect = !filtered.every((g) => g.selected);
  filtered.forEach((g) => { g.selected = shouldSelect; });
  render();
});

$("export").addEventListener("click", async () => {
  const selected = groups.filter((g) => g.selected);
  if (!selected.length) return;

  $("export").disabled = true;
  $("scan").disabled = true;
  setStatus(`Extrayendo ${selected.length} grupo(s)... Mantén WhatsApp Web abierto.`);
  try {
    const result = await send("EXPORT_GROUPS", {
      groups: selected,
      dedupe: $("dedupe").checked,
      includeWithoutPhone: $("includeWithoutPhone").checked,
      resolveHiddenLids: $("resolveHiddenLids").checked
    });
    setStatus(result.message || "Exportación completada.");
  } catch (e) {
    setStatus(e.message || "Error al exportar.", true);
  } finally {
    $("scan").disabled = false;
    render();
  }
});

// Detectar automáticamente al abrir el popup
runScan();
