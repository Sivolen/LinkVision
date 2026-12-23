// base.js - глобальные функции для всех страниц
let connectionToast = null;
let connectionToastTimer = null;
let wasDisconnected = false;

(function() {
    // Глобальные переменные (устанавливаются из шаблона)
    window.Logger = {
        enabledDebug: window.debugMode || false,
        info: function(...args) { console.log('[INFO]', ...args); },
        warn: function(...args) { console.warn('[WARN]', ...args); },
        error: function(...args) { console.error('[ERROR]', ...args); },
        debug: function(...args) { if (this.enabledDebug) console.debug('[DEBUG]', ...args); }
    };
    // ============================================================================
    // УТИЛИТА: Модальное окно подтверждения действия (Promise-based)
    // ============================================================================
    window.confirmAction = function({
        title = t('common.confirmTitle'),
        message = t('common.areYouSure'),
        confirmText = t('common.delete'),
        variant = 'danger'
    } = {}, onConfirm = null, onCancel = null) {
        let opts;
        // Поддержка старого синтаксиса: confirmAction(title, message, onConfirm, onCancel)
        if (arguments.length > 0 && typeof arguments[0] === 'string') {
            opts = {
                title: arguments[0],
                message: arguments[1] || t('common.areYouSure'),
                confirmText: t('common.delete'),
                variant: 'danger'
            };
            if (typeof arguments[2] === 'function') opts.onConfirm = arguments[2];
            if (typeof arguments[3] === 'function') opts.onCancel = arguments[3];
        } else {
            opts = { title, message, confirmText, variant };
            if (typeof onConfirm === 'function') opts.onConfirm = onConfirm;
            if (typeof onCancel === 'function') opts.onCancel = onCancel;
        }

        return new Promise((resolve) => {
            const modalEl = document.getElementById('confirmModal');
            if (!modalEl) {
                // Fallback: нативный confirm(), если модалки нет
                const confirmed = confirm(`${opts.title}\n\n${opts.message}`);
                if (confirmed && opts.onConfirm) opts.onConfirm();
                else if (!confirmed && opts.onCancel) opts.onCancel();
                resolve(confirmed);
                return;
            }

            // The confirm button's class changes with the requested variant,
            // so it cannot be used as its selector on the next invocation.
            const modalTitle = modalEl.querySelector('#confirmModalTitle');
            const modalMessage = modalEl.querySelector('#confirmModalMessage');
            const confirmBtn = modalEl.querySelector('#confirmModalConfirmBtn');
            const cancelBtn = modalEl.querySelector('#confirmModalCancelBtn');
            if (!modalTitle || !modalMessage || !confirmBtn || !cancelBtn) {
                const confirmed = confirm(`${opts.title}\n\n${opts.message}`);
                if (confirmed && opts.onConfirm) opts.onConfirm();
                else if (!confirmed && opts.onCancel) opts.onCancel();
                resolve(confirmed);
                return;
            }

            modalTitle.textContent = opts.title;
            modalMessage.textContent = opts.message;
            confirmBtn.textContent = opts.confirmText || t('common.delete');
            confirmBtn.className = `btn btn-${opts.variant || 'danger'}`;
            confirmBtn.disabled = false;

            const cleanup = () => {
                confirmBtn.removeEventListener('click', onConfirmClick);
                cancelBtn.removeEventListener('click', onCancelClick);
                modalEl.removeEventListener('hidden.bs.modal', onHidden);
                confirmBtn.disabled = false;
            };

            const onConfirmClick = () => {
                confirmBtn.disabled = true;
                confirmBtn.textContent = t('common.running');
                if (opts.onConfirm) {
                    const result = opts.onConfirm();
                    if (result && typeof result.finally === 'function') {
                        // Async: ждём промис
                        result.finally(() => {
                            cleanup();
                            resolve(true);
                            const modal = bootstrap.Modal.getInstance(modalEl);
                            modal?.hide();
                        });
                    } else {
                        cleanup();
                        resolve(true);
                        const modal = bootstrap.Modal.getInstance(modalEl);
                        modal?.hide();
                    }
                } else {
                    cleanup();
                    resolve(true);
                    const modal = bootstrap.Modal.getInstance(modalEl);
                    modal?.hide();
                }
            };

            const onCancelClick = () => {
                cleanup();
                resolve(false);
                const modal = bootstrap.Modal.getInstance(modalEl);
                modal?.hide();
            };

            const onHidden = () => {
                cleanup();
                resolve(false);
            };

            confirmBtn.addEventListener('click', onConfirmClick);
            cancelBtn.addEventListener('click', onCancelClick);
            modalEl.addEventListener('hidden.bs.modal', onHidden);

            const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
            modal.show();
        });
    };
    window.getCsrfToken = function() {
        const meta = document.querySelector('meta[name="csrf-token"]');
        return meta ? meta.getAttribute('content') : '';
    };

    window.showToast = function(title, message, type = 'success', options = {}) {
        const toastEl = document.getElementById('liveToast');
        if (!toastEl) {
            console.log(`[${type}] ${title}: ${message}`);
            if (type === 'error') alert(title + ': ' + message);
            return null;
        }
        const toast = bootstrap.Toast.getOrCreateInstance(toastEl, { delay: options.autoHide === false ? 0 : 3500 });
        document.getElementById('toastTitle').textContent = title;
        document.getElementById('toastMessage').textContent = message;
        document.getElementById('toastTime').textContent = t('common.justNow');
        const icon = document.getElementById('toastIcon');
        const header = toastEl.querySelector('.toast-header');
        if (type === 'error') {
            if (icon) icon.className = 'fas fa-exclamation-circle text-danger me-2';
            if (header) header.style.borderLeft = '4px solid #ef4444';
        } else if (type === 'info') {
            if (icon) icon.className = 'fas fa-info-circle text-info me-2';
            if (header) header.style.borderLeft = '4px solid #3b82f6';
        } else {
            if (icon) icon.className = 'fas fa-check-circle text-success me-2';
            if (header) header.style.borderLeft = '4px solid #22c55e';
        }
        toast.show();
        return toast;
    };

    window.getErrorMessage = async function(response) {
        try {
            const data = await response.clone().json();
            return data.error || t('toast.httpError', { status: response.status, statusText: response.statusText });
        } catch (e) {
            try {
                const text = await response.clone().text();
                if (text) return text;
            } catch (e2) {}
            return t('toast.httpError', { status: response.status, statusText: response.statusText });
        }
    };

    window.updateBackendStatus = function(isConnected) {
        const dot = document.getElementById('backend-status-dot');
        const text = document.getElementById('backend-status-text');
        if (!dot || !text) return;
        if (isConnected) {
            dot.className = 'status-dot online';
            text.textContent = t('connection.serverUp');
        } else {
            dot.className = 'status-dot offline';
            text.textContent = t('connection.serverDown');
        }
    };

    window.toggleSidebar = function() {
        const sidebar = document.getElementById('sidebar');
        const toggle = document.getElementById('sidebarToggle');
        sidebar.classList.toggle('collapsed');
        const icon = toggle.querySelector('i');
        if (sidebar.classList.contains('collapsed')) {
            icon.classList.remove('fa-bars', 'fa-chevron-left');
            icon.classList.add('fa-chevron-right');
        } else {
            icon.classList.remove('fa-bars', 'fa-chevron-right');
            icon.classList.add('fa-chevron-left');
        }
        localStorage.setItem('sidebarCollapsed', sidebar.classList.contains('collapsed'));
    };

    window.toggleTheme = function() {
        const html = document.documentElement;
        const currentTheme = html.getAttribute('data-theme');
        const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
        html.setAttribute('data-theme', newTheme);
        localStorage.setItem('theme', newTheme);
        const icon = document.querySelector('.theme-toggle i');
        if (newTheme === 'dark') {
            icon.classList.remove('fa-moon');
            icon.classList.add('fa-sun');
        } else {
            icon.classList.remove('fa-sun');
            icon.classList.add('fa-moon');
        }
        if (typeof updateGroupLabelColor === 'function') {
            updateGroupLabelColor();
        }
    };

    window.toggleMobileSidebar = function() {
        const sidebar = document.getElementById('sidebar');
        if (sidebar) {
            sidebar.classList.toggle('show');
        }
    };

    // ─── Дерево сайдбара (папки + карты) ───────────────────────────────────

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str == null ? '' : String(str);
        return div.innerHTML;
    }

    // Значение используется внутри одинарного JS-литерала в inline onclick.
    // HTML-экранирования недостаточно: апостроф из имени карты/папки может
    // закрыть строку и превратить имя в исполняемый JS.
    // Порядок применения на месте использования: escapeJsString -> escapeHtml
    // -> замена ". escapeHtml построен на textContent/innerHTML и кавычки НЕ
    // экранирует, а двойная кавычка закрыла бы сам HTML-атрибут onclick
    // (проверено парсером: имя x" onmouseover="... превращалось в новый
    // атрибут). Замена "&quot;" идёт последней, чтобы её & не был
    // заэкранирован вторично.
    function escapeJsString(str) {
        return String(str == null ? '' : str)
            .replace(/\\/g, '\\\\')
            .replace(/'/g, "\\'")
            .replace(/\r/g, '\\r')
            .replace(/\n/g, '\\n')
            .replace(/\u2028/g, '\\u2028')
            .replace(/\u2029/g, '\\u2029');
    }

    function getExpandedFolderIds() {
        try {
            const raw = localStorage.getItem('sidebarExpandedFolders');
            return new Set(raw ? JSON.parse(raw) : []);
        } catch (e) {
            return new Set();
        }
    }

    function setExpandedFolderIds(set) {
        localStorage.setItem('sidebarExpandedFolders', JSON.stringify(Array.from(set)));
    }

    // Плоский индекс папок последнего загруженного дерева — используется для
    // заполнения select'а "переместить в папку" и для вычисления нового
    // порядка при drag-and-drop, чтобы не гонять лишние запросы.
    let lastSidebarTree = null;

    function flattenFolders(node, depth, out) {
        (node.children || []).forEach(item => {
            if (item.type === 'folder') {
                out.push({ id: item.id, name: item.name, depth });
                flattenFolders(item, depth + 1, out);
            }
        });
    }

    // ─── Drag-and-drop в дереве сайдбара ───────────────────────────────────
    //
    // Один и тот же жест обслуживает два разных действия, различаемых по
    // тому, В КАКУЮ ТРЕТЬ строки отпустили курсор:
    // - верхняя/нижняя треть любой строки (карта или папка) → переставить
    //   элемент до/после неё в СПИСКЕ ТОГО ЖЕ уровня (reorder);
    // - средняя треть строки ПАПКИ → переместить перетаскиваемый элемент
    //   ВНУТРЬ этой папки (move).
    // При переносе между разными уровнями (не reorder, а drop в незнакомый
    // список) сначала физически переносим элемент (те же API, что и у кнопки
    // "переместить в папку"/модалки папки), и только потом сохраняем порядок
    // на новом уровне — иначе сервер отклонит reorder как несоответствующий
    // заявленному уровню (это защита от обхода прав через reorder-эндпоинт).
    let dragState = null; // { type: 'map'|'folder', id, parentFolderId }

    function clearDragIndicators() {
        document.querySelectorAll('.drag-over-top, .drag-over-bottom, .drag-over-folder').forEach(el => {
            el.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-folder');
        });
    }

    function attachDragHandlers(rowEl, type, id, parentFolderId) {
        rowEl.draggable = true;
        rowEl.addEventListener('dragstart', (e) => {
            e.stopPropagation();
            dragState = { type, id, parentFolderId };
            rowEl.classList.add('dragging');
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', `${type}:${id}`); // Firefox требует непустой setData
        });
        rowEl.addEventListener('dragend', () => {
            rowEl.classList.remove('dragging');
            clearDragIndicators();
            dragState = null;
        });
    }

    function attachDropZone(rowEl, type, id, parentFolderId, isFolder) {
        rowEl.addEventListener('dragover', (e) => {
            if (!dragState) return;
            if (dragState.type === 'folder' && dragState.id === id) return; // папка не может принять сама себя

            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';

            const rect = rowEl.getBoundingClientRect();
            const ratio = (e.clientY - rect.top) / rect.height;

            clearDragIndicators();
            if (isFolder && ratio > 0.25 && ratio < 0.75) {
                rowEl.classList.add('drag-over-folder');
                rowEl.dataset.dropMode = 'into';
            } else if (ratio <= 0.5) {
                rowEl.classList.add('drag-over-top');
                rowEl.dataset.dropMode = 'before';
            } else {
                rowEl.classList.add('drag-over-bottom');
                rowEl.dataset.dropMode = 'after';
            }
        });

        rowEl.addEventListener('dragleave', () => {
            rowEl.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-folder');
        });

        rowEl.addEventListener('drop', (e) => {
            if (!dragState) return;
            e.preventDefault();
            e.stopPropagation();
            const mode = rowEl.dataset.dropMode;
            const source = dragState;
            clearDragIndicators();
            dragState = null;
            handleSidebarDrop(source, { type, id, parentFolderId }, mode);
        });
    }

    function findContainerChildren(parentFolderId) {
        if (parentFolderId === null || parentFolderId === undefined) {
            return lastSidebarTree ? (lastSidebarTree.children || []) : [];
        }
        function search(node) {
            if (!node || !node.children) return null;
            for (const child of node.children) {
                if (child.type === 'folder') {
                    if (child.id === parentFolderId) return child.children || [];
                    const found = search(child);
                    if (found) return found;
                }
            }
            return null;
        }
        return search(lastSidebarTree) || [];
    }

    async function moveItemToFolder(item, newParentId) {
        const url = item.type === 'map' ? `/api/map/${item.id}/folder` : `/api/folder/${item.id}`;
        const body = item.type === 'map' ? { folder_id: newParentId } : { parent_id: newParentId };
        try {
            const res = await fetch(url, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCsrfToken() },
                body: JSON.stringify(body),
            });
            if (!res.ok) throw new Error(await window.getErrorMessage(res));
            return true;
        } catch (err) {
            showToast(t('toast.errorTitle'), err.message, 'error');
            return false;
        }
    }

    async function saveSidebarOrder(parentFolderId, items) {
        try {
            const res = await fetch('/api/sidebar/reorder', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCsrfToken() },
                body: JSON.stringify({ parent_folder_id: parentFolderId, items }),
            });
            if (!res.ok) throw new Error(await window.getErrorMessage(res));
            return true;
        } catch (err) {
            showToast(t('toast.errorTitle'), err.message, 'error');
            return false;
        }
    }

    async function handleSidebarDrop(source, target, mode) {
        if (source.type === target.type && source.id === target.id) return; // бросили на себя же

        if (mode === 'into') {
            const ok = await moveItemToFolder(source, target.id);
            if (ok) {
                const expanded = getExpandedFolderIds();
                expanded.add(target.id);
                setExpandedFolderIds(expanded);
                window.loadSidebarMaps();
            }
            return;
        }

        const sameLevel = source.parentFolderId === target.parentFolderId;
        const siblings = findContainerChildren(target.parentFolderId).map(c => ({ type: c.type, id: c.id }));

        if (sameLevel) {
            const idx = siblings.findIndex(s => s.type === source.type && s.id === source.id);
            if (idx !== -1) siblings.splice(idx, 1);
        } else {
            // Перетащили из другого уровня — сперва физически переносим, потом
            // вставляем в локальный снимок целевого уровня (в siblings его
            // ещё нет, поэтому просто вставляем без предварительного удаления).
            const ok = await moveItemToFolder(source, target.parentFolderId);
            if (!ok) return;
        }

        const targetIdx = siblings.findIndex(s => s.type === target.type && s.id === target.id);
        const insertAt = mode === 'before' ? targetIdx : targetIdx + 1;
        siblings.splice(insertAt < 0 ? siblings.length : insertAt, 0, { type: source.type, id: source.id });

        await saveSidebarOrder(target.parentFolderId, siblings);
        window.loadSidebarMaps();
    }

    function buildMapElement(map, depth, parentFolderId) {
        const isActive = window.currentMapId && window.currentMapId == map.id;
        const currentUserId = window.currentUserId || 0;
        const isAdmin = window.isAdmin || false;
        const canManage = map.owner_id == currentUserId || isAdmin;
        let actionsHtml = '';
        if (canManage) {
            const safeName = escapeHtml(escapeJsString(map.name)).replace(/"/g, '&quot;');
            actionsHtml = `
                <button class="btn-map-action" onclick="editMap(event, ${map.id}, '${safeName}')" title="${escapeHtml(t('contextMenu.edit') || 'Edit')}">
                    <i class="fas fa-edit"></i>
                </button>
                <button class="btn-map-action" onclick="moveMapPrompt(event, ${map.id}, '${safeName}')" title="${escapeHtml(t('sidebar.moveToFolder') || 'Move')}">
                    <i class="fas fa-folder-open"></i>
                </button>
                <button class="btn-map-action" onclick="deleteMap(event, ${map.id})" title="${escapeHtml(t('common.delete') || 'Delete')}">
                    <i class="fas fa-trash"></i>
                </button>
            `;
        }
        const badgeHtml = map.down_count > 0 ? `<span class="badge bg-danger">${map.down_count}</span>` : '';
        const li = document.createElement('li');
        li.innerHTML = `
            <a href="/map/${map.id}" class="map-item ${isActive ? 'active' : ''}" style="padding-left: ${12 + depth * 20}px">
                <span class="map-item-icon"><i class="fas fa-map-marked-alt"></i></span>
                <span class="map-item-name">${escapeHtml(map.name)}</span>
                <div class="map-item-right">
                    <div class="map-item-actions">${actionsHtml}</div>
                    ${badgeHtml}
                </div>
            </a>
        `;
        const rowEl = li.querySelector('a');
        attachDragHandlers(rowEl, 'map', map.id, parentFolderId);
        attachDropZone(rowEl, 'map', map.id, parentFolderId, false);
        return li;
    }

    function buildFolderElement(folder, depth, expandedIds, parentFolderId) {
        const currentUserId = window.currentUserId || 0;
        const isAdmin = window.isAdmin || false;
        const canManage = folder.owner_id == currentUserId || isAdmin;
        const isExpanded = expandedIds.has(folder.id);

        const li = document.createElement('li');
        li.className = 'folder-item-wrapper';

        const row = document.createElement('div');
        row.className = 'map-item folder-item';
        row.style.paddingLeft = `${12 + depth * 20}px`;

        let actionsHtml = '';
        if (canManage) {
            const safeName = escapeHtml(escapeJsString(folder.name)).replace(/"/g, '&quot;');
            actionsHtml = `
                <button class="btn-map-action" onclick="renameFolderPrompt(event, ${folder.id}, '${safeName}')" title="${escapeHtml(t('contextMenu.edit') || 'Rename')}">
                    <i class="fas fa-edit"></i>
                </button>
                <button class="btn-map-action" onclick="openFolderPermissionsModal(event, ${folder.id}, '${safeName}')" title="${escapeHtml(t('sidebar.folderPermissions') || 'Permissions')}">
                    <i class="fas fa-user-shield"></i>
                </button>
                <button class="btn-map-action" onclick="deleteFolderPrompt(event, ${folder.id}, '${safeName}')" title="${escapeHtml(t('common.delete') || 'Delete')}">
                    <i class="fas fa-trash"></i>
                </button>
            `;
        }
        const badgeHtml = folder.down_count > 0 ? `<span class="badge bg-danger">${folder.down_count}</span>` : '';

        row.innerHTML = `
            <span class="map-item-icon folder-toggle-icon"><i class="fas fa-chevron-${isExpanded ? 'down' : 'right'}"></i></span>
            <span class="map-item-icon"><i class="fas fa-folder${isExpanded ? '-open' : ''}"></i></span>
            <span class="map-item-name">${escapeHtml(folder.name)}</span>
            <div class="map-item-right">
                <div class="map-item-actions">${actionsHtml}</div>
                ${badgeHtml}
            </div>
        `;
        row.addEventListener('click', () => window.toggleSidebarFolder(folder.id));
        attachDragHandlers(row, 'folder', folder.id, parentFolderId);
        attachDropZone(row, 'folder', folder.id, parentFolderId, true);
        li.appendChild(row);

        const childrenUl = document.createElement('ul');
        childrenUl.className = 'map-list folder-children';
        if (!isExpanded) childrenUl.style.display = 'none';
        renderSidebarNode(childrenUl, folder, depth + 1, expandedIds);
        li.appendChild(childrenUl);

        return li;
    }

    function renderSidebarNode(container, node, depth, expandedIds) {
        (node.children || []).forEach(item => {
            if (item.type === 'folder') {
                container.appendChild(buildFolderElement(item, depth, expandedIds, node.id));
            } else {
                container.appendChild(buildMapElement(item, depth, node.id));
            }
        });
    }

    window.toggleSidebarFolder = function(folderId) {
        const expanded = getExpandedFolderIds();
        if (expanded.has(folderId)) {
            expanded.delete(folderId);
        } else {
            expanded.add(folderId);
        }
        setExpandedFolderIds(expanded);
        window.loadSidebarMaps();
    };

    window.filterSidebarMaps = function(query) {
        const list = document.getElementById('sidebarMapList');
        if (!list || !lastSidebarTree) return;
        const term = query.trim().toLocaleLowerCase();
        const filterNode = node => {
            if (node.type !== 'folder') return node.name.toLocaleLowerCase().includes(term) ? node : null;
            const children = (node.children || []).map(filterNode).filter(Boolean);
            return node.name.toLocaleLowerCase().includes(term) ? node : children.length ? { ...node, children } : null;
        };
        const tree = term ? { ...lastSidebarTree, children: (lastSidebarTree.children || []).map(filterNode).filter(Boolean) } : lastSidebarTree;
        const expanded = getExpandedFolderIds();
        if (term) {
            const expand = node => { if (node.type === 'folder') { expanded.add(node.id); (node.children || []).forEach(expand); } };
            (tree.children || []).forEach(expand);
        }
        list.replaceChildren();
        renderSidebarNode(list, tree, 0, expanded);
    };

    window.loadSidebarMaps = function() {
        fetch('/api/sidebar-tree', { cache: 'no-store' })
            .then(res => res.ok ? res.json() : { id: null, children: [] })
            .then(tree => {
                lastSidebarTree = tree;
                const list = document.getElementById('sidebarMapList');
                if (!list) return;
                window.filterSidebarMaps(document.getElementById('sidebarMapSearch')?.value || '');
            })
            .catch(err => Logger.error('Error loading sidebar tree:', err));
    };

    // ─── CRUD папок ─────────────────────────────────────────────────────────

    // Одна модалка на создание И переименование — отличаются только заголовком
    // и тем, какой запрос уходит по подтверждению (см. confirmFolderNameModal).
    let folderNameModalMode = null;     // 'create' | 'rename'
    let folderNameModalContext = null;  // parentId для create, folderId для rename

    function openFolderNameModal(mode, context, titleKey, titleFallback, initialValue) {
        folderNameModalMode = mode;
        folderNameModalContext = context;

        const titleEl = document.getElementById('folderNameModalTitle');
        if (titleEl) titleEl.textContent = t(titleKey) || titleFallback;

        const input = document.getElementById('folderNameInput');
        if (input) input.value = initialValue || '';

        const modalEl = document.getElementById('folderNameModal');
        if (!modalEl) return;
        const modal = new bootstrap.Modal(modalEl);
        modal.show();
        modalEl.addEventListener('shown.bs.modal', () => {
            if (input) {
                input.focus();
                input.select();
            }
        }, { once: true });
    }

    window.createFolderPrompt = function(parentId) {
        openFolderNameModal('create', parentId, 'sidebar.newFolderTitle', 'New folder', '');
    };

    window.renameFolderPrompt = function(event, folderId, currentName) {
        event.stopPropagation();
        openFolderNameModal('rename', folderId, 'sidebar.renameFolderTitle', 'Rename folder', currentName);
    };

    window.confirmFolderNameModal = function() {
        const input = document.getElementById('folderNameInput');
        const name = input ? input.value.trim() : '';
        if (!name) {
            showToast(t('toast.errorTitle'), t('sidebar.folderNameRequired') || 'Folder name is required', 'warning');
            return;
        }

        const modalEl = document.getElementById('folderNameModal');
        const closeModal = () => {
            const inst = modalEl && bootstrap.Modal.getInstance(modalEl);
            if (inst) inst.hide();
        };

        if (folderNameModalMode === 'create') {
            const parentId = folderNameModalContext;
            fetch('/api/folder', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCsrfToken() },
                body: JSON.stringify({ name, parent_id: parentId }),
            })
                .then(async res => {
                    if (!res.ok) throw new Error(await window.getErrorMessage(res));
                    closeModal();
                    if (parentId) {
                        const expanded = getExpandedFolderIds();
                        expanded.add(parentId);
                        setExpandedFolderIds(expanded);
                    }
                    window.loadSidebarMaps();
                })
                .catch(err => showToast(t('toast.errorTitle'), err.message, 'error'));
        } else if (folderNameModalMode === 'rename') {
            fetch(`/api/folder/${folderNameModalContext}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCsrfToken() },
                body: JSON.stringify({ name }),
            })
                .then(async res => {
                    if (!res.ok) throw new Error(await window.getErrorMessage(res));
                    closeModal();
                    window.loadSidebarMaps();
                })
                .catch(err => showToast(t('toast.errorTitle'), err.message, 'error'));
        }
    };

    // Enter в поле ввода = подтвердить, как обычно ждут от диалога с одним полем
    document.addEventListener('DOMContentLoaded', () => {
        const input = document.getElementById('folderNameInput');
        if (input) {
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    window.confirmFolderNameModal();
                }
            });
        }
    });

    window.deleteFolderPrompt = function(event, folderId, folderName) {
        event.stopPropagation();
        confirmAction(
            t('sidebar.deleteFolderTitle') || 'Delete folder',
            t('sidebar.deleteFolderConfirm', { name: folderName }) || `Delete folder "${folderName}"?`,
            () => {
                fetch(`/api/folder/${folderId}`, { method: 'DELETE', headers: { 'X-CSRFToken': getCsrfToken() } })
                    .then(async res => {
                        if (res.status === 409) {
                            // Папка не пуста — уточняем, действительно ли переносить
                            // содержимое в корень, а не молча отказывать.
                            confirmAction(
                                t('sidebar.deleteFolderTitle') || 'Delete folder',
                                t('sidebar.deleteFolderCascadeConfirm', { name: folderName })
                                    || `Folder "${folderName}" is not empty. Delete it anyway? Maps inside will be moved to the root, subfolders will be removed as well (maps in them are also just moved to root, not deleted).`,
                                () => {
                                    fetch(`/api/folder/${folderId}?cascade=true`, { method: 'DELETE', headers: { 'X-CSRFToken': getCsrfToken() } })
                                        .then(async res2 => {
                                            if (!res2.ok) throw new Error(await window.getErrorMessage(res2));
                                            window.loadSidebarMaps();
                                        })
                                        .catch(err => showToast(t('toast.errorTitle'), err.message, 'error'));
                                }
                            );
                            return;
                        }
                        if (!res.ok) throw new Error(await window.getErrorMessage(res));
                        window.loadSidebarMaps();
                    })
                    .catch(err => showToast(t('toast.errorTitle'), err.message, 'error'));
            }
        );
    };

    // ─── Перемещение карты между папками ───────────────────────────────────

    let moveMapTargetId = null;

    window.moveMapPrompt = function(event, mapId, mapName) {
        event.preventDefault();
        event.stopPropagation();
        moveMapTargetId = mapId;

        const label = document.getElementById('moveMapLabel');
        if (label) label.textContent = mapName;

        const select = document.getElementById('moveMapFolderSelect');
        if (select && lastSidebarTree) {
            select.innerHTML = '<option value="">' + (t('sidebar.rootNoFolder') || '— Root (no folder) —') + '</option>';
            const flat = [];
            flattenFolders(lastSidebarTree, 0, flat);
            flat.forEach(f => {
                const opt = document.createElement('option');
                opt.value = f.id;
                opt.textContent = '\u00A0\u00A0'.repeat(f.depth) + f.name;
                select.appendChild(opt);
            });
        }

        const modalEl = document.getElementById('moveMapModal');
        if (modalEl) new bootstrap.Modal(modalEl).show();
    };

    window.confirmMoveMap = function() {
        if (!moveMapTargetId) return;
        const select = document.getElementById('moveMapFolderSelect');
        const folderId = select && select.value ? parseInt(select.value) : null;

        fetch(`/api/map/${moveMapTargetId}/folder`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCsrfToken() }, body: JSON.stringify({ folder_id: folderId }) })
            .then(async res => {
                if (!res.ok) throw new Error(await window.getErrorMessage(res));
                const modalEl = document.getElementById('moveMapModal');
                if (modalEl) {
                    const inst = bootstrap.Modal.getInstance(modalEl);
                    if (inst) inst.hide();
                }
                if (folderId) {
                    const expanded = getExpandedFolderIds();
                    expanded.add(folderId);
                    setExpandedFolderIds(expanded);
                }
                window.loadSidebarMaps();
            })
            .catch(err => showToast(t('toast.errorTitle'), err.message, 'error'));
    };

    // ─── Права на папку ─────────────────────────────────────────────────────

    let currentFolderPermissionsId = null;

    window.openFolderPermissionsModal = function(event, folderId, folderName) {
        event.stopPropagation();
        currentFolderPermissionsId = folderId;

        const nameEl = document.getElementById('folderPermissionsFolderName');
        if (nameEl) nameEl.textContent = folderName;

        loadFolderPermissions(folderId);
        loadUsersForFolderPermission();

        const modalEl = document.getElementById('folderPermissionsModal');
        if (modalEl) new bootstrap.Modal(modalEl).show();
    };

    function getRoleBadge(role) {
        const badges = {
            viewer: '<span class="badge bg-info">' + (t('modal.permissions.badgeViewer') || 'Viewer') + '</span>',
            editor: '<span class="badge bg-primary">' + (t('modal.permissions.badgeEditor') || 'Editor') + '</span>',
            admin: '<span class="badge bg-danger">' + (t('modal.permissions.badgeAdmin') || 'Admin') + '</span>',
        };
        return badges[role] || `<span class="badge bg-secondary">${escapeHtml(role)}</span>`;
    }

    function loadFolderPermissions(folderId) {
        const container = document.getElementById('folderPermissionsList');
        if (!container) return;
        container.innerHTML = '<div class="text-center"><div class="spinner-border spinner-border-sm"></div></div>';

        fetch(`/api/folder/${folderId}/permissions`)
            .then(res => res.ok ? res.json() : [])
            .then(permissions => {
                if (!permissions.length) {
                    container.innerHTML = '<p class="text-muted">' + (t('modal.permissions.noPerms') || 'No permissions yet') + '</p>';
                    return;
                }
                let html = '<div class="table-responsive"><table class="table table-sm"><tbody>';
                permissions.forEach(perm => {
                    const nameLabel = perm.username || (perm.role === 'editor'
                        ? (t('modal.permissions.allOperatorsEditor') || 'All operators (editor)')
                        : (t('modal.permissions.allOperatorsViewer') || 'All operators (viewer)'));
                    html += `<tr>
                        <td>${escapeHtml(nameLabel)}</td>
                        <td>${getRoleBadge(perm.role)}</td>
                        <td class="text-end">
                            <button class="btn btn-sm btn-outline-danger" onclick="deleteFolderPermission(${perm.id})">
                                <i class="fas fa-trash"></i>
                            </button>
                        </td>
                    </tr>`;
                });
                html += '</tbody></table></div>';
                container.innerHTML = html;
            })
            .catch(err => {
                container.innerHTML = '<div class="alert alert-danger">' + escapeHtml(err.message) + '</div>';
            });
    }

    function loadUsersForFolderPermission() {
        const select = document.getElementById('folderPermissionUserSelect');
        if (!select) return;
        select.innerHTML = '<option value="">' + t('common.loading') + '</option>';

        // Тот же приём, что и в permissions.js для карт: страница /admin/users
        // рендерит обычную HTML-таблицу пользователей, парсим её вместо
        // отдельного JSON API (которого для списка пользователей сейчас нет).
        fetch('/admin/users')
            .then(res => res.text())
            .then(html => {
                const doc = new DOMParser().parseFromString(html, 'text/html');
                const rows = doc.querySelectorAll('table tbody tr');
                select.innerHTML = '<option value="">' + (t('modal.permissions.selectUser') || 'Select user') + '</option>';
                rows.forEach(row => {
                    const cells = row.querySelectorAll('td');
                    if (cells.length < 6) return;
                    const isAdminCell = cells[2];
                    if (isAdminCell.querySelector('.bg-success')) return; // пропускаем админов
                    const userId = parseInt(cells[0].textContent.replace('#', '').trim());
                    const username = cells[1].textContent.trim();
                    const isOperator = cells[3].querySelector('.bg-info') !== null;
                    const option = document.createElement('option');
                    option.value = userId;
                    option.textContent = username + (isOperator ? ' (Operator)' : '');
                    select.appendChild(option);
                });
            })
            .catch(() => {
                select.innerHTML = '<option value="">' + t('common.loadError') + '</option>';
            });
    }

    window.addFolderPermission = function() {
        if (!currentFolderPermissionsId) return;
        const userId = document.getElementById('folderPermissionUserSelect').value;
        const role = document.getElementById('folderPermissionRoleSelect').value;
        if (!userId) {
            showToast(t('toast.errorTitle'), t('modal.permissions.selectUser'), 'warning');
            return;
        }
        fetch(`/api/folder/${currentFolderPermissionsId}/permissions`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCsrfToken() }, body: JSON.stringify({ user_id: parseInt(userId), role }) })
            .then(async res => {
                if (!res.ok) throw new Error(await window.getErrorMessage(res));
                loadFolderPermissions(currentFolderPermissionsId);
                loadUsersForFolderPermission();
                window.loadSidebarMaps();
            })
            .catch(err => showToast(t('toast.errorTitle'), err.message, 'error'));
    };

    window.addFolderRolePermission = function() {
        if (!currentFolderPermissionsId) return;
        const role = document.getElementById('folderOperatorRoleSelect').value;
        fetch(`/api/folder/${currentFolderPermissionsId}/permissions`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCsrfToken() }, body: JSON.stringify({ role }) })
            .then(async res => {
                if (!res.ok) throw new Error(await window.getErrorMessage(res));
                loadFolderPermissions(currentFolderPermissionsId);
                window.loadSidebarMaps();
            })
            .catch(err => showToast(t('toast.errorTitle'), err.message, 'error'));
    };

    window.deleteFolderPermission = function(permId) {
        if (!currentFolderPermissionsId) return;
        fetch(`/api/folder/${currentFolderPermissionsId}/permissions/${permId}`, { method: 'DELETE', headers: { 'X-CSRFToken': getCsrfToken() } })
            .then(async res => {
                if (!res.ok) throw new Error(await window.getErrorMessage(res));
                loadFolderPermissions(currentFolderPermissionsId);
                window.loadSidebarMaps();
            })
            .catch(err => showToast(t('toast.errorTitle'), err.message, 'error'));
    };

    window.deleteMap = function(event, mapId) {
        event.preventDefault();
        event.stopPropagation();
        confirmAction(t('map.deleteTitle'), t('map.deleteConfirm'), () => {
            window.setSkipNextMapUpdate();
            fetch(`/api/map/${mapId}`, {
                method: 'DELETE',
                headers: { 'X-CSRFToken': getCsrfToken() }
            })
            .then(async res => {
                if (res.ok) {
                    if (window.currentMapId == mapId) {
                        window.location.href = '/';
                        return;
                    }
                    const mapItemElement = document.querySelector(`.map-item[href="/map/${mapId}"]`);
                    if (mapItemElement) {
                        const li = mapItemElement.closest('li');
                        if (li) li.remove();
                    }
                    showToast(t('toast.successTitle'), t('map.deleted'), 'success');
                } else {
                    const errorMsg = await getErrorMessage(res);
                    showToast(t('toast.errorTitle'), errorMsg, 'error');
                }
            })
            .catch(err => {
                Logger.error('Error deleting map:', err);
                showToast(t('toast.errorTitle'), t('map.deleteFailed'), 'error');
            })
            .finally(() => window.clearSkipNextMapUpdate());
        });
    };

    window.editMap = function(event, mapId, mapName) {
        event.preventDefault();
        event.stopPropagation();
        document.getElementById('edit_map_id').value = mapId;
        document.getElementById('edit_map_name').value = mapName;
        document.getElementById('edit_map_background').value = '';
        document.getElementById('edit_map_remove_bg').checked = false;
        const modal = new bootstrap.Modal(document.getElementById('editMapModal'));
        modal.show();
    };

    window.importMapNew = function() {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json,text/json';
        input.onchange = function(e) {
            const file = e.target.files[0];
            if (!file) return;

            const reader = new FileReader();
            reader.onload = async function(ev) {
                try {
                    // JSON files exported by some editors/older versions may start
                    // with an UTF-8 BOM. JSON.parse() rejects it, so remove it first.
                    const text = String(ev.target.result || '').replace(/^\uFEFF/, '').trim();
                    if (!text) {
                        throw new Error(t('importExport.emptyFile'));
                    }

                    const data = JSON.parse(text);
                    if (!data || typeof data !== 'object' || Array.isArray(data)) {
                        throw new Error(t('importExport.invalidStructure'));
                    }
                    if (data.devices !== undefined && !Array.isArray(data.devices) ||
                        data.links !== undefined && !Array.isArray(data.links) ||
                        data.groups !== undefined && !Array.isArray(data.groups)) {
                        throw new Error(t('importExport.invalidStructure'));
                    }

                    // ID is local to the source DB. For "Import map" we always
                    // create a new map; the backend also supports an unknown ID.
                    delete data.id;

                    window.setSkipNextMapUpdate();
                    const response = await fetch('/api/map/import', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-CSRFToken': getCsrfToken()
                        },
                        body: JSON.stringify(data)
                    });

                    if (!response.ok) {
                        const errorMsg = await getErrorMessage(response);
                        throw new Error(errorMsg);
                    }

                    const result = await response.json();
                    alert(t('importExport.done'));
                    if (result.id) {
                        window.location.href = `/map/${result.id}`;
                    } else {
                        location.reload();
                    }
                } catch (ex) {
                    Logger.error('Error importing map:', ex);
                    alert(ex instanceof SyntaxError
                        ? t('importExport.badJson')
                        : (ex.message || t('importExport.error')));
                } finally {
                    window.clearSkipNextMapUpdate();
                }
            };
            reader.onerror = function() {
                alert(t('importExport.readError'));
            };
            reader.readAsText(file, 'UTF-8');
        };
        input.click();
    };

    // Инициализация при загрузке DOM
    document.addEventListener('DOMContentLoaded', function() {
        const monitoringMenu = document.getElementById('monitoringAdminMenu');
        monitoringMenu?.querySelector('summary')?.addEventListener('click', event => {
            const sidebar = document.getElementById('sidebar');
            if (!sidebar?.classList.contains('collapsed') || !window.matchMedia('(min-width: 769px)').matches) return;
            event.preventDefault();
            window.toggleSidebar();
            monitoringMenu.open = true;
        });

        // Глобальный обработчик для data-confirm-delete (замена confirm())
        document.addEventListener('submit', async function(e) {
            const form = e.target;
            const confirmBtn = form.querySelector('[data-confirm-delete]');
            if (!confirmBtn) return;

            e.preventDefault();
            const action = confirmBtn.getAttribute('data-confirm-delete');
            const label = t(`confirmDelete.labels.${action}`);
            // t() вернёт сам ключ, если метки нет — тогда падаем на «элемент»
            const safeLabel = label.startsWith('confirmDelete.') ? t('common.element') : label;
            const confirmed = await window.confirmAction({
                title: t('confirmDelete.title'),
                message: t('confirmDelete.message', { label: safeLabel }),
                confirmText: t('common.delete'),
                variant: 'danger'
            });
            if (!confirmed) return;

            // Восстанавливаем обработчик и отправляем форму
            form.removeEventListener('submit', arguments.callee);
            form.submit();
        });

        // Ширина сайдбара из localStorage + перетаскиваемый сплиттер
        (function setupSidebarResizer() {
            const MIN = 200, MAX = 480, KEY = 'sidebarWidth';
            const root = document.documentElement;

            const saved = parseInt(localStorage.getItem(KEY), 10);
            if (saved && saved >= MIN && saved <= MAX) {
                root.style.setProperty('--sidebar-width', saved + 'px');
            }

            const sidebar = document.getElementById('sidebar');
            const resizer = document.getElementById('sidebarResizer');
            if (!sidebar || !resizer) return;

            let dragging = false;

            const onMove = (e) => {
                if (!dragging) return;
                const w = Math.max(200, Math.min(800, e.clientX));
                root.style.setProperty('--sidebar-width', w + 'px');
            };
            const onUp = () => {
                if (!dragging) return;
                dragging = false;
                resizer.classList.remove('dragging');
                document.body.classList.remove('resizing-sidebar');
                const px = parseInt(getComputedStyle(root).getPropertyValue('--sidebar-width'), 10);
                if (px) localStorage.setItem(KEY, px);
            };

            resizer.addEventListener('pointerdown', (e) => {
                if (sidebar.classList.contains('collapsed')) return; // свёрнутый не тянем
                dragging = true;
                resizer.setPointerCapture(e.pointerId);
                resizer.classList.add('dragging');
                document.body.classList.add('resizing-sidebar');
                e.preventDefault();
            });
            window.addEventListener('pointermove', onMove);
            window.addEventListener('pointerup', onUp);

            // Двойной клик по ручке — сброс к ширине по умолчанию
            resizer.addEventListener('dblclick', () => {
                root.style.removeProperty('--sidebar-width');
                localStorage.removeItem(KEY);
            });
        })();

        // Кастомный тултип с названием карты, когда сайдбар свёрнут
        // (названия скрыты, показываем их по наведению рядом с пунктом).
        (function setupCollapsedMapTooltip() {
            const sidebar = document.getElementById('sidebar');
            if (!sidebar) return;
            let tip = null;

            const hide = () => { if (tip) tip.classList.remove('visible'); };

            sidebar.addEventListener('mouseover', (e) => {
                if (!sidebar.classList.contains('collapsed')) return;
                const item = e.target.closest('.map-item');
                if (!item) return;
                const nameEl = item.querySelector('.map-item-name');
                const name = (nameEl ? nameEl.textContent : item.textContent).trim();
                if (!name) return;
                if (!tip) {
                    tip = document.createElement('div');
                    tip.className = 'sidebar-tooltip';
                    document.body.appendChild(tip);
                }
                tip.textContent = name;
                const r = item.getBoundingClientRect();
                tip.style.top = (r.top + r.height / 2) + 'px';
                tip.style.left = (r.right + 12) + 'px';
                tip.classList.add('visible');
            });
            sidebar.addEventListener('mouseout', (e) => {
                const item = e.target.closest('.map-item');
                if (!item) return;
                // Не прячем, пока курсор переходит между внутренними элементами
                // того же пункта (иначе тултип мигает при движении по иконке/тексту).
                if (e.relatedTarget && item.contains(e.relatedTarget)) return;
                hide();
            });
            // Прячем при уходе курсора из сайдбара. (Раньше был transitionend на
            // сайдбаре — он ловил анимацию :hover самого пункта и прятал тултип
            // сразу после показа.)
            sidebar.addEventListener('mouseleave', hide);
        })();

        const savedSidebar = localStorage.getItem('sidebarCollapsed');
        if (savedSidebar === 'true') {
            const sidebar = document.getElementById('sidebar');
            if (sidebar) {
                sidebar.classList.add('collapsed');
                const icon = document.querySelector('#sidebarToggle i');
                if (icon) {
                    icon.classList.remove('fa-bars', 'fa-chevron-left');
                    icon.classList.add('fa-chevron-right');
                }
            }
        }
        const savedTheme = localStorage.getItem('theme') || 'light';
        document.documentElement.setAttribute('data-theme', savedTheme);
        if (savedTheme === 'dark') {
            const icon = document.querySelector('.theme-toggle i');
            if (icon) {
                icon.classList.remove('fa-moon');
                icon.classList.add('fa-sun');
            }
        }
        if (document.getElementById('sidebar') && typeof loadSidebarMaps === 'function') {
            loadSidebarMaps();
        }
        const sidebar = document.getElementById('sidebar');
        const toggleIcon = document.querySelector('.sidebar-toggle i');
        if (sidebar && toggleIcon) {
            if (sidebar.classList.contains('collapsed')) {
                toggleIcon.classList.remove('fa-bars', 'fa-chevron-left');
                toggleIcon.classList.add('fa-chevron-right');
            } else {
                toggleIcon.classList.remove('fa-bars', 'fa-chevron-right');
                toggleIcon.classList.add('fa-chevron-left');
            }
        }
        setInterval(() => {
        fetch('/api/maps', {
                method: 'GET',
                headers: { 'X-CSRFToken': getCsrfToken() }
            }).catch(() => {});
        }, 5 * 60 * 1000);
    });

    // Инициализация сокета (только для авторизованных)
    if (window.currentUserId !== undefined && window.currentUserId !== null) {
        (function initGlobalSocket() {
            if (window.socket) return;

            const versionReloadKey = 'linkvision-version-reload-target';
            let versionCheckInFlight = null;
            let versionReloadScheduled = false;
            let manualReconnectTimer = null;
            let manualReconnectAttempt = 0;
            let disconnectTimes = [];
            let lastFrequentNotice = 0;
            let lastMonitorNotice = 0;
            let lastMonitorFailureNotice = 0;

            // Separate notices do not share the global toast used by other actions.
            const showConnectionNotice = (title, message, { persistent = false, settings = false, kind = 'connection' } = {}) => {
                let container = document.getElementById('connection-notices');
                if (!container) {
                    container = document.createElement('div');
                    container.id = 'connection-notices';
                    container.className = 'connection-notices';
                    document.body.appendChild(container);
                }
                container.querySelectorAll('.connection-notice').forEach(item => { if (item.dataset.kind === kind) item.remove(); });
                const notice = document.createElement('div');
                notice.dataset.kind = kind;
                notice.className = 'connection-notice';
                notice.setAttribute('role', 'status');
                const heading = document.createElement('strong');
                heading.textContent = title;
                const body = document.createElement('div');
                body.textContent = message;
                const close = document.createElement('button');
                close.type = 'button';
                close.className = 'connection-notice-close';
                close.setAttribute('aria-label', t('connection.dismiss'));
                close.textContent = '×';
                close.addEventListener('click', () => notice.remove());
                notice.append(heading, close, body);
                if (settings) {
                    const link = document.createElement('a');
                    link.href = '/admin/monitoring/settings';
                    link.textContent = t('connection.monitorSettings');
                    notice.appendChild(link);
                }
                container.appendChild(notice);
                if (!persistent) window.setTimeout(() => notice.remove(), 10000);
            };

            const checkMonitorHealth = async () => {
                if (!window.isAdmin || document.visibilityState !== 'visible') return;
                try {
                    const response = await fetch('/admin/monitor-health', { cache: 'no-store', credentials: 'same-origin' });
                    if (!response.ok || response.redirected) return;
                    const health = await response.json();
                    const now = Date.now();
                    const stale = health.age_seconds != null &&
                        health.age_seconds >= Math.max(300, health.interval * 3, health.elapsed * 3);
                    const failed = health.consecutive_failures >= 2 || stale;
                    if (!failed) {
                        document.querySelector('#connection-notices [data-kind="monitor-failure"]')?.remove();
                        lastMonitorFailureNotice = 0;
                    } else if (now - lastMonitorFailureNotice >= 300000) {
                        lastMonitorFailureNotice = now;
                        showConnectionNotice(t('connection.monitorFailureTitle'), t('connection.monitorFailureMsg'),
                            { persistent: true, settings: true, kind: 'monitor-failure' });
                    }
                    if (failed || health.consecutive_overruns < 3) {
                        document.querySelector('#connection-notices [data-kind="monitor"]')?.remove();
                        lastMonitorNotice = 0;
                    } else if (now - lastMonitorNotice >= 300000) {
                        lastMonitorNotice = now;
                        showConnectionNotice(t('connection.monitorTitle'), t('connection.monitorMsg', {
                            elapsed: Number(health.elapsed).toFixed(1), interval: health.interval
                        }), { persistent: true, settings: true, kind: 'monitor' });
                    }
                } catch (error) {
                    Logger.debug('Monitor health check failed:', error);
                }
            };

            // Пользователь сейчас что-то делает (модалка, перетаскивание, режим
            // создания связи, несохранённые запросы) — авто-reload потерял бы
            // его работу, поэтому откладываем обновление до паузы.
            const isUserBusy = () => {
                if (document.querySelector('.modal.show')) return true;
                return typeof window.isMapBusy === 'function' && window.isMapBusy();
            };

            const reloadWhenIdle = (serverVersion) => {
                showToast(
                    t('connection.updateTitle'),
                    t(isUserBusy() ? 'connection.updatePendingMsg' : 'connection.updateMsg', { version: serverVersion }),
                    'info',
                    { autoHide: false }
                );
                let idleTicks = 0;
                const timer = window.setInterval(() => {
                    idleTicks = isUserBusy() ? 0 : idleTicks + 1;
                    // ~2 с подряд без активности — можно безопасно обновляться.
                    if (idleTicks >= 2) {
                        window.clearInterval(timer);
                        window.dispatchEvent(new Event('linkvision:before-auto-reload'));
                        window.location.reload();
                    }
                }, 1000);
            };

            // Socket.IO сам НЕ переподключается, если сервер закрыл соединение
            // ('io server disconnect', отказ middleware/сессии) — сокет остаётся
            // с active === false. Без этого вкладка, которая всегда на виду
            // (монитор/NOC-стена), оставалась бы отключённой навсегда: ручной
            // connect() был только на visibilitychange/online.
            const scheduleManualReconnect = () => {
                if (manualReconnectTimer) return;
                const base = Math.min(30000, 2000 * Math.pow(2, manualReconnectAttempt));
                manualReconnectAttempt += 1;
                const delay = Math.round(base * (0.5 + Math.random() * 0.5));
                manualReconnectTimer = window.setTimeout(() => {
                    manualReconnectTimer = null;
                    if (window.socket && !window.socket.connected && !window.socket.active) {
                        window.socket.connect();
                    }
                }, delay);
            };

            const checkServerVersion = () => {
                if (versionCheckInFlight) return versionCheckInFlight;

                versionCheckInFlight = (async () => {
                    try {
                        // Relative URL keeps this request on the public HTTPS
                        // origin in deployments where Nginx proxies to localhost.
                        const response = await fetch('/api/app-version', {
                            method: 'GET',
                            credentials: 'same-origin',
                            cache: 'no-store',
                            headers: { 'Accept': 'application/json' }
                        });

                        if (response.redirected || response.status === 401) {
                            // Фоновый API-запрос не должен становиться страницей
                            // возврата после повторного входа.
                            window.location.assign('/auth/login');
                            return;
                        }
                        if (!response.ok) return;

                        const contentType = response.headers.get('content-type') || '';
                        if (!contentType.includes('application/json')) return;

                        const data = await response.json();
                        const serverVersion = String(data.version || '');
                        const serverBuild = String(data.build || '');
                        const pageVersion = String(window.appVersion || '');
                        const pageBuild = String(window.appBuild || '');
                        if (!serverVersion || !pageVersion) return;

                        // build сравниваем только когда он известен и серверу, и
                        // странице: страница старого релиза без build не должна
                        // уходить в бесконечный reload.
                        const buildDiffers = !!(serverBuild && pageBuild && serverBuild !== pageBuild);
                        const reloadTarget = serverVersion + '|' + serverBuild;

                        if (serverVersion === pageVersion && !buildDiffers) {
                            try { sessionStorage.removeItem(versionReloadKey); } catch (error) {}
                            return;
                        }
                        if (versionReloadScheduled) return;

                        let previousTarget = '';
                        try { previousTarget = sessionStorage.getItem(versionReloadKey) || ''; } catch (error) {}
                        if (previousTarget === reloadTarget) {
                            showToast(
                                t('connection.updateTitle'),
                                t('connection.updateStuckMsg'),
                                'info',
                                { autoHide: false }
                            );
                            return;
                        }

                        try { sessionStorage.setItem(versionReloadKey, reloadTarget); } catch (error) {}
                        versionReloadScheduled = true;
                        reloadWhenIdle(serverVersion);
                    } catch (error) {
                        Logger.debug('App version check failed:', error);
                    }
                })();

                return versionCheckInFlight.finally(() => {
                    versionCheckInFlight = null;
                });
            };

            const markConnectionLost = () => {
                if (connectionToastTimer) {
                    window.clearTimeout(connectionToastTimer);
                    connectionToastTimer = null;
                }
                updateBackendStatus(false);
                if (!wasDisconnected) {
                    connectionToast = showToast(t('connection.lostTitle'), t('connection.lostMsg'), 'error', { autoHide: false });
                }
                wasDisconnected = true;
            };

            // No host override: the browser connects to this page's public
            // origin. HTTPS therefore uses WSS through the existing Nginx
            // /socket.io/ proxy, never the backend's private localhost address.
            window.socket = io({
                reconnection: true,
                reconnectionAttempts: Infinity,
                reconnectionDelay: 1000,
                reconnectionDelayMax: 30000,
                randomizationFactor: 0.5,
                timeout: 20000
            });
            window.socket.on('connect', () => {
                if (window.debugMode) Logger.info('Socket connected (global)');
                manualReconnectAttempt = 0;
                if (manualReconnectTimer) {
                    window.clearTimeout(manualReconnectTimer);
                    manualReconnectTimer = null;
                }
                checkServerVersion();
                if (window.currentMapId) {
                    window.socket.emit('join_room', `map_${window.currentMapId}`);
                    // `connect` fires both on the initial connection and after a
                    // reconnect. Always request a fresh status snapshot here so
                    // we do not depend on a separate Socket.IO `reconnect` event.
                    // This also makes the recovery path deterministic when the
                    // client library changes its manager/socket event ordering.
                    window.socket.emit('request_status', { map_id: window.currentMapId });
                }
                updateBackendStatus(true);
                if (wasDisconnected) {
                    const now = Date.now();
                    disconnectTimes = disconnectTimes.filter(time => now - time < 300000);
                    if (disconnectTimes.length >= 3 && now - lastFrequentNotice >= 300000) {
                        lastFrequentNotice = now;
                        showConnectionNotice(t('connection.frequentTitle'), t('connection.frequentMsg', { count: disconnectTimes.length }), { persistent: true, kind: 'frequent' });
                    } else {
                        showConnectionNotice(t('connection.interruptedTitle'), t('connection.interruptedMsg'));
                    }
                    connectionToast = showToast(t('connection.restoredTitle'), t('connection.restoredMsg'), 'success', { autoHide: 3000 });
                    wasDisconnected = false;
                    if (connectionToast) {
                        const restoredToast = connectionToast;
                        connectionToastTimer = window.setTimeout(() => {
                            if (connectionToast === restoredToast && !wasDisconnected) {
                                restoredToast.hide();
                                connectionToast = null;
                            }
                            connectionToastTimer = null;
                        }, 3000);
                    }
                }
            });
            window.socket.on('disconnect', (reason) => {
                Logger.warn('Socket disconnected (global):', reason);
                if (!wasDisconnected) {
                    disconnectTimes.push(Date.now());
                }
                markConnectionLost();
                if (reason === 'io server disconnect') {
                    // Если причина — истёкшая сессия, проверка версии получит
                    // редирект на /auth/login и отправит пользователя на вход.
                    checkServerVersion();
                    scheduleManualReconnect();
                }
            });
            window.socket.on('connect_error', (error) => {
                Logger.warn('Socket connection error:', error);
                markConnectionLost();
                // active === false: менеджер сдался (сервер отклонил подключение).
                if (window.socket && !window.socket.active) {
                    checkServerVersion();
                    scheduleManualReconnect();
                }
            });

            // Start with a version check and keep long-running displays current.
            checkServerVersion();
            if (window.isAdmin) {
                checkMonitorHealth();
                window.setInterval(checkMonitorHealth, 30000);
            }
            window.setInterval(() => {
                if (document.visibilityState === 'visible') checkServerVersion();
            }, 60 * 1000);

            // Ресинк по возврату вкладки в фокус — не только по socket
            // 'reconnect'. Socket.IO переподключается только если формально
            // словил disconnect (истёк pingTimeout, ~20-40с). Свёрнутая
            // вкладка/уснувший ноутбук часто переживают недолгое сетевое
            // моргание БЕЗ формального disconnect: соединение с точки зрения
            // Socket.IO живо, а конкретные эмиты (device_status_batch),
            // отправленные сервером в этот момент, тихо теряются — реального
            // подтверждения доставки у volatile-эмитов нет. visibilitychange —
            // дешёвый дополнительный триггер:
            // при возврате на вкладку просто просим текущее состояние карты
            // заново, независимо от того, считает ли сокет себя живым.
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState !== 'visible') return;
                checkServerVersion();
                if (!window.socket) return;

                if (!window.socket.connected && !window.socket.active) {
                    window.socket.connect();
                    return;
                }
                if (window.currentMapId && window.socket.connected) {
                    window.socket.emit('request_status', { map_id: window.currentMapId });
                }
            });

            window.addEventListener('online', () => {
                checkServerVersion();
                if (window.socket && !window.socket.connected && !window.socket.active) {
                    window.socket.connect();
                }
            });
            window.addEventListener('offline', markConnectionLost);
        })();
    }
})();
// Обработчик формы редактирования карты
const editMapForm = document.getElementById('editMapForm');
if (editMapForm) {
    editMapForm.addEventListener('submit', function(e) {
        e.preventDefault();
        const mapId = document.getElementById('edit_map_id').value;
        const name = document.getElementById('edit_map_name').value;
        const fileInput = document.getElementById('edit_map_background');
        const removeBg = document.getElementById('edit_map_remove_bg').checked;

        const formData = new FormData();
        formData.append('name', name);
        if (fileInput.files[0]) {
            formData.append('background', fileInput.files[0]);
        }
        if (removeBg) {
            formData.append('remove_background', 'true');
        }
        window.setSkipNextMapUpdate();
        fetch(`/api/map/${mapId}`, {
            method: 'PUT',
            headers: {
                'X-CSRFToken': getCsrfToken()
            },
            body: formData
        })
        .then(async res => {
            if (!res.ok) {
                const errorMsg = await getErrorMessage(res);
                throw new Error(errorMsg);
            }
            return res.json();
        })
        .then(data => {
            const mapItem = document.querySelector(`.map-item[href="/map/${mapId}"] .map-item-name`);
            if (mapItem) mapItem.textContent = data.name;
            if (window.currentMapId == mapId) {
                // Обновляем фон (если он изменился)
                if (typeof window.updateMapBackground === 'function') {
                    window.updateMapBackground(data.background);
                }
                // Перезагружаем все элементы карты (устройства, связи)
                if (typeof window.reloadMapElements === 'function') {
                    window.reloadMapElements();
                }
            }
            // Null-check: модалка может быть не инициализирована
            const editMapModalEl = document.getElementById('editMapModal');
            (bootstrap.Modal.getInstance(editMapModalEl) ?? new bootstrap.Modal(editMapModalEl)).hide();
            showToast(t('toast.successTitle'), t('map.updated'), 'success');
        })
        .catch(err => {
            Logger.error(err);
            showToast(t('toast.errorTitle'), err.message || t('map.saveError'), 'error');
        })
        .finally(() => window.clearSkipNextMapUpdate());
    });
}
