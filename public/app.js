(() => {
    const PERIOD_DAYS = { '24h': 1, '7day': 7, '1month': 30, '3month': 90, '6month': 180, '12month': 365 };
    const GENRE_PALETTE = [
        '#2f5d8c', '#c45a3d', '#4d8b55', '#d49a2a', '#7b5299',
        '#2a8c8c', '#c74b7a', '#7a8c2a', '#b86f2c', '#4669a3'
    ];
    const SPECIAL_COLORS = { Outros: '#8e9499', 'Sem gênero': '#bdb7a6' };
    const COUNTRY_ALIASES = {
        'united states': 'united states of america',
        england: 'united kingdom',
        scotland: 'united kingdom',
        wales: 'united kingdom',
        'northern ireland': 'united kingdom',
        'czech republic': 'czechia',
        'russian federation': 'russia',
        'republic of korea': 'south korea',
        'bosnia and herzegovina': 'bosnia and herz.',
        'dominican republic': 'dominican rep.',
        'democratic republic of the congo': 'dem. rep. congo',
        'republic of the congo': 'congo',
        'central african republic': 'central african rep.',
        'south sudan': 's. sudan',
        'north macedonia': 'macedonia',
        'ivory coast': "côte d'ivoire"
    };
    const PLACEHOLDER_IMG = `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#d9d7bf"/><text x="20" y="25" text-anchor="middle" font-size="16" fill="#666">♪</text></svg>'
    )}`;
    const WORLD_ATLAS_URL = 'https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json';

    const state = {
        rangeMode: 'preset',
        period: '7day',
        startDate: '',
        endDate: '',
        granularity: 'auto',
        activeUsers: [],
        selectedUsers: new Set(),
        usersLoaded: false
    };

    const charts = { genres: null, hourly: null, timeline: null };
    let abortCtrl = null;
    let worldGeometryPromise = null;

    // Preview de áudio (volume fixo em 20%)
    const audio = new Audio();
    audio.volume = 0.2;
    let activeCoverEl = null;

    document.addEventListener('DOMContentLoaded', () => {
        initAudioPreview();
        initFilters();
        loadDashboard();
    });

    // ==================== Filtros ====================

    function initFilters() {
        const startInput = document.getElementById('startDate');
        const endInput = document.getElementById('endDate');
        const presetsEl = document.getElementById('periodPresets');
        const usersEl = document.getElementById('userCheckboxes');

        syncDateInputs(state.period);

        presetsEl.addEventListener('click', (e) => {
            const btn = e.target.closest('.preset-btn[data-period]');
            if (!btn) return;
            selectPreset(btn.dataset.period);
        });

        const onManualDate = () => {
            if (!startInput.value && !endInput.value) return selectPreset('overall');
            state.rangeMode = 'custom';
            state.startDate = startInput.value;
            state.endDate = endInput.value;
            presetsEl.querySelectorAll('.preset-btn').forEach(b => b.classList.remove('is-active'));
            markPending(true);
        };
        startInput.addEventListener('change', onManualDate);
        endInput.addEventListener('change', onManualDate);

        const onEnter = (e) => { if (e.key === 'Enter') { onManualDate(); applyFilters(); } };
        startInput.addEventListener('keydown', onEnter);
        endInput.addEventListener('keydown', onEnter);

        document.getElementById('btnRefresh').addEventListener('click', applyFilters);

        document.getElementById('btnSelectAllUsers').addEventListener('click', () => {
            state.selectedUsers = new Set(state.activeUsers);
            syncUserCheckboxes();
            markPending(true);
        });

        document.getElementById('btnClearUsers').addEventListener('click', () => {
            state.selectedUsers.clear();
            syncUserCheckboxes();
            markPending(true);
        });

        usersEl.addEventListener('change', (e) => {
            const cb = e.target.closest('input[type="checkbox"]');
            if (!cb) return;
            if (cb.checked) state.selectedUsers.add(cb.value);
            else state.selectedUsers.delete(cb.value);
            cb.closest('.user-chip')?.classList.toggle('is-checked', cb.checked);
            updateUserBadge();
            markPending(true);
        });

        document.getElementById('granularitySelect').addEventListener('change', (e) => {
            state.granularity = e.target.value;
            applyFilters();
        });
    }

    function selectPreset(period) {
        state.rangeMode = 'preset';
        state.period = period;
        document.querySelectorAll('#periodPresets .preset-btn').forEach(btn => {
            btn.classList.toggle('is-active', btn.dataset.period === period);
        });
        syncDateInputs(period);
        markPending(true);
    }

    function syncDateInputs(period) {
        const now = new Date();
        const today = formatLocalInputDate(now);
        const startInput = document.getElementById('startDate');
        const endInput = document.getElementById('endDate');

        if (period === 'overall') {
            startInput.value = '';
            endInput.value = today;
        } else {
            const days = PERIOD_DAYS[period] || 7;
            startInput.value = formatLocalInputDate(new Date(now.getTime() - days * 86_400_000));
            endInput.value = today;
        }
        state.startDate = startInput.value;
        state.endDate = endInput.value;
    }

    function populateUsers(users) {
        if (!users || state.usersLoaded) return;
        state.activeUsers = users;
        state.selectedUsers = new Set(users);
        state.usersLoaded = true;

        const container = document.getElementById('userCheckboxes');
        if (!users.length) {
            container.innerHTML = '<span class="empty-inline">Nenhum usuário encontrado.</span>';
            updateUserBadge();
            return;
        }

        container.innerHTML = users.map(u => {
            const safe = escapeHtml(u);
            return `<label class="user-chip is-checked"><input type="checkbox" value="${safe}" checked><span>${safe}</span></label>`;
        }).join('');
        updateUserBadge();
    }

    function syncUserCheckboxes() {
        document.querySelectorAll('#userCheckboxes .user-chip').forEach(chip => {
            const cb = chip.querySelector('input[type="checkbox"]');
            if (!cb) return;
            cb.checked = state.selectedUsers.has(cb.value);
            chip.classList.toggle('is-checked', cb.checked);
        });
        updateUserBadge();
    }

    function updateUserBadge() {
        const total = state.activeUsers.length;
        const selected = state.selectedUsers.size;
        const badge = document.getElementById('userCountBadge');
        if (total === 0 || selected === total) badge.textContent = '(Todos)';
        else if (selected === 0) badge.textContent = '(Nenhum)';
        else badge.textContent = `(${selected} de ${total})`;
    }

    function markPending(pending) {
        document.getElementById('btnRefresh').classList.toggle('has-pending', pending);
    }

    function applyFilters() {
        markPending(false);
        loadDashboard();
    }

    // ==================== Dados da API ====================

    async function loadDashboard() {
        if (state.usersLoaded && state.selectedUsers.size === 0) {
            renderEmptySelection();
            return;
        }

        if (abortCtrl) abortCtrl.abort();
        const ctrl = new AbortController();
        abortCtrl = ctrl;

        const qs = new URLSearchParams();
        const allSelected = !state.usersLoaded || state.selectedUsers.size === state.activeUsers.length;
        qs.set('user', allSelected ? 'group' : Array.from(state.selectedUsers).join(','));
        if (state.rangeMode === 'custom') {
            if (state.startDate) qs.set('from', state.startDate);
            if (state.endDate) qs.set('to', state.endDate);
        } else {
            qs.set('period', state.period);
        }
        qs.set('granularity', state.granularity);

        setLoading(true);
        try {
            const res = await fetch(`/api/data?${qs.toString()}`, {
                credentials: 'include',
                signal: ctrl.signal
            });
            if (res.status === 401 || res.status === 403) {
                document.getElementById('errorMsg').style.display = 'block';
                document.getElementById('contentArea').style.display = 'none';
                return;
            }
            if (!res.ok) throw new Error(`HTTP ${res.status}`);

            const data = await res.json();
            populateUsers(data.activeUsers);
            renderDashboard(data);
        } catch (err) {
            if (err.name === 'AbortError') return;
            console.error(err);
            alert('Erro ao carregar os dados. Verifique a conexão com a API.');
        } finally {
            if (abortCtrl === ctrl) {
                abortCtrl = null;
                setLoading(false);
            }
        }
    }

    function setLoading(loading) {
        const btn = document.getElementById('btnRefresh');
        btn.disabled = loading;
        btn.textContent = loading ? 'Carregando...' : 'Atualizar';
        document.getElementById('contentArea').style.opacity = loading ? '0.5' : '1';
        if (loading) document.getElementById('errorMsg').style.display = 'none';
    }

    function renderDashboard(data) {
        stopPreview();
        document.getElementById('contentArea').style.display = 'flex';
        renderKpis(data);

        const topGenreNames = (data.topTags || []).slice(0, 10).map(t => t[0]);
        const colorMap = buildGenreColors(topGenreNames.concat('Outros'));

        renderGenresChart(data.topTags || [], data.totalScrobbles || 0, colorMap);
        renderHourlyChart(data.hourlyActivity || []);
        renderTimelineChart(data.genreTimeline, colorMap);
        renderWorldMap(data.countryActivity || []);

        renderTopList('topTracksList', data.topTracks, {
            empty: 'Nenhuma música encontrada no período.',
            title: t => t.track,
            subtitle: t => t.artist,
            preview: t => t.preview
        });
        renderTopList('topAlbumsList', data.topAlbums, {
            empty: 'Nenhum álbum encontrado no período.',
            title: al => al.album,
            subtitle: al => al.artist
        });
        renderTopList('topArtistsList', data.topArtists, {
            empty: 'Nenhum artista encontrado no período.',
            title: a => a.artist,
            subtitle: a => a.area
        });
    }

    function renderEmptySelection() {
        stopPreview();
        Object.keys(charts).forEach(destroyChart);
        destroyWorldMap();
        renderKpis({ totalScrobbles: 0, totalTracks: 0, totalArtists: 0, totalMinutes: 0 });
        for (const id of ['topTracksList', 'topAlbumsList', 'topArtistsList']) {
            document.getElementById(id).innerHTML = '<div class="empty-state">Selecione pelo menos um usuário para visualizar os dados.</div>';
        }
    }

    function renderKpis(data) {
        document.getElementById('kpiTotalScrobbles').textContent = (data.totalScrobbles || 0).toLocaleString('pt-BR');
        document.getElementById('kpiTotalTracks').textContent = (data.totalTracks || 0).toLocaleString('pt-BR');
        document.getElementById('kpiTotalArtists').textContent = (data.totalArtists || 0).toLocaleString('pt-BR');
        document.getElementById('kpiTotalMinutes').textContent = (data.totalMinutes || 0).toLocaleString('pt-BR');
    }

    // ==================== Listas Top 20 & Preview (20% volume) ====================

    function renderTopList(containerId, items, cfg) {
        const container = document.getElementById(containerId);
        if (!items || !items.length) {
            container.innerHTML = `<div class="empty-state">${escapeHtml(cfg.empty)}</div>`;
            return;
        }

        container.innerHTML = items.map((item, idx) => {
            const title = escapeHtml(cfg.title(item) || '');
            const subtitle = escapeHtml(cfg.subtitle ? (cfg.subtitle(item) || '') : '');
            const imgSrc = escapeHtml(item.image || PLACEHOLDER_IMG);
            const previewUrl = cfg.preview ? cfg.preview(item) : null;
            const imgTag = `<img class="item-img" src="${imgSrc}" alt="" loading="lazy" onerror="this.src='${PLACEHOLDER_IMG}'">`;
            const media = previewUrl
                ? `<span class="preview-cover" data-preview="${escapeHtml(previewUrl)}" title="Ouvir prévia (30s)">${imgTag}</span>`
                : imgTag;

            const count = Number(item.playcount || 0);
            const countLabel = `${count.toLocaleString('pt-BR')} ${count === 1 ? 'scrobble' : 'scrobbles'}`;

            return `
                <div class="list-item">
                    <span class="item-rank">${idx + 1}</span>
                    ${media}
                    <div class="item-info">
                        <div class="item-title" title="${title}">${title}</div>
                        ${subtitle ? `<div class="item-subtitle" title="${subtitle}">${subtitle}</div>` : ''}
                    </div>
                    <span class="item-count">${countLabel}</span>
                </div>
            `;
        }).join('');
    }

    function initAudioPreview() {
        document.addEventListener('click', (e) => {
            const cover = e.target.closest('.preview-cover[data-preview]');
            if (!cover) return;

            const url = cover.dataset.preview;
            if (!url) return;

            if (activeCoverEl === cover && !audio.paused) {
                stopPreview();
                return;
            }

            stopPreview();
            activeCoverEl = cover;
            cover.classList.add('is-playing');
            audio.src = url;
            audio.volume = 0.2;
            audio.play().catch(() => stopPreview());
        });

        audio.addEventListener('ended', stopPreview);
        audio.addEventListener('error', stopPreview);
    }

    function stopPreview() {
        audio.pause();
        audio.removeAttribute('src');
        if (activeCoverEl) {
            activeCoverEl.classList.remove('is-playing');
            activeCoverEl = null;
        }
    }

    // ==================== Gráficos (Chart.js) ====================

    function buildGenreColors(genres) {
        const map = new Map();
        let idx = 0;
        for (const g of genres) {
            if (!map.has(g)) map.set(g, SPECIAL_COLORS[g] || GENRE_PALETTE[idx++ % GENRE_PALETTE.length]);
        }
        return map;
    }

    function destroyChart(key) {
        if (charts[key]) {
            charts[key].destroy();
            charts[key] = null;
        }
    }

    function renderGenresChart(topTags, totalScrobbles, colorMap) {
        destroyChart('genres');
        if (!topTags.length || !totalScrobbles) return;

        const items = topTags.slice(0, 10);
        const sumTop = items.reduce((acc, it) => acc + it[1], 0);
        const others = Math.max(0, totalScrobbles - sumTop);
        if (others > 0) items.push(['Outros', others]);

        const labels = items.map(it => it[0]);
        const values = items.map(it => it[1]);

        charts.genres = new Chart(document.getElementById('genresChart').getContext('2d'), {
            type: 'doughnut',
            data: {
                labels,
                datasets: [{
                    data: values,
                    backgroundColor: labels.map(l => colorMap.get(l) || '#8e9499'),
                    borderColor: '#ffffff',
                    borderWidth: 2,
                    hoverOffset: 6
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                cutout: '50%',
                plugins: {
                    legend: {
                        position: 'bottom',
                        labels: {
                            boxWidth: 10,
                            padding: 6,
                            font: { size: 11 },
                            generateLabels(chart) {
                                const ds = chart.data.datasets[0];
                                return chart.data.labels.map((label, i) => ({
                                    text: `${label} (${pct(ds.data[i], totalScrobbles)}%)`,
                                    fillStyle: ds.backgroundColor[i],
                                    strokeStyle: '#ffffff',
                                    lineWidth: 1,
                                    hidden: !chart.getDataVisibility(i),
                                    index: i
                                }));
                            }
                        }
                    },
                    tooltip: {
                        callbacks: {
                            label: ctx => ` ${ctx.label}: ${fmtCountPct(ctx.parsed, totalScrobbles)}`
                        }
                    }
                }
            }
        });
    }

    function renderHourlyChart(hourly) {
        destroyChart('hourly');
        const values = Array.isArray(hourly) && hourly.length === 24 ? hourly : new Array(24).fill(0);
        const total = values.reduce((a, b) => a + b, 0);
        if (!total) return;

        const hourColor = (h) => (h < 6 ? '#2f4b7c' : h < 12 ? '#d49a2a' : h < 18 ? '#4d8b55' : '#7b5299');

        charts.hourly = new Chart(document.getElementById('hourlyChart').getContext('2d'), {
            type: 'polarArea',
            data: {
                labels: values.map((_, h) => `${String(h).padStart(2, '0')}h`),
                datasets: [{
                    data: values,
                    backgroundColor: values.map((_, h) => hexToRgba(hourColor(h), 0.78)),
                    borderColor: values.map((_, h) => hourColor(h)),
                    borderWidth: 1
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                startAngle: -0.5 * Math.PI,
                scales: {
                    r: {
                        beginAtZero: true,
                        ticks: { display: false },
                        grid: { color: '#dcdcdc' },
                        angleLines: { display: true, color: '#e6e6e6' },
                        pointLabels: {
                            display: true,
                            centerPointLabels: true,
                            font: { size: 10 },
                            callback: (label, idx) => (idx % 3 === 0 ? label : '')
                        }
                    }
                },
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            title: items => {
                                const h = items[0].dataIndex;
                                return `${String(h).padStart(2, '0')}h–${String((h + 1) % 24).padStart(2, '0')}h`;
                            },
                            label: ctx => ` ${fmtCountPct(ctx.parsed.r ?? 0, total)}`
                        }
                    }
                }
            }
        });
    }

    function renderTimelineChart(timeline, colorMap) {
        destroyChart('timeline');
        if (!timeline?.buckets?.length) return;

        const totals = timeline.totals || [];
        const showPoints = timeline.buckets.length <= 24;

        charts.timeline = new Chart(document.getElementById('genreTimelineChart').getContext('2d'), {
            type: 'line',
            data: {
                labels: timeline.buckets.map(b => formatBucketLabel(b, timeline.granularity)),
                datasets: timeline.series.map(s => {
                    const color = colorMap.get(s.genre) || '#8e9499';
                    return {
                        label: s.genre,
                        data: s.data,
                        backgroundColor: hexToRgba(color, 0.72),
                        borderColor: color,
                        borderWidth: 1.5,
                        fill: true,
                        tension: 0.38,
                        pointRadius: showPoints ? 2 : 0,
                        pointHoverRadius: 4,
                        stack: 'genres'
                    };
                })
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                interaction: { mode: 'index', intersect: false },
                scales: {
                    x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 10, font: { size: 11 } } },
                    y: { stacked: true, beginAtZero: true, grid: { color: '#dcdcdc' }, ticks: { font: { size: 11 } } }
                },
                plugins: {
                    legend: { position: 'bottom', labels: { boxWidth: 10, padding: 6, font: { size: 11 } } },
                    tooltip: {
                        callbacks: {
                            label: ctx => {
                                const val = ctx.parsed.y ?? 0;
                                return val ? ` ${ctx.dataset.label}: ${fmtCountPct(val, totals[ctx.dataIndex] || 0)}` : null;
                            },
                            footer: items => items.length
                                ? `Total no intervalo: ${(totals[items[0].dataIndex] || 0).toLocaleString('pt-BR')} scrobbles`
                                : ''
                        }
                    }
                }
            }
        });
    }

    // ==================== Mapa por País (D3 + TopoJSON) ====================

    function destroyWorldMap() {
        const stage = document.getElementById('worldMapChart');
        if (stage) stage.innerHTML = '';
    }

    async function renderWorldMap(countryActivity) {
        destroyWorldMap();
        const stage = document.getElementById('worldMapChart');
        if (!stage || typeof d3 === 'undefined' || typeof topojson === 'undefined') return;

        const totals = new Map();
        let grandTotal = 0;
        let maxVal = 1;

        for (const item of countryActivity || []) {
            if (!item.country || !item.playcount) continue;
            const key = normalizeCountry(item.country);
            const next = (totals.get(key) || 0) + item.playcount;
            totals.set(key, next);
            grandTotal += item.playcount;
            if (next > maxVal) maxVal = next;
        }
        if (!grandTotal) return;

        const features = await getWorldGeometry().catch(() => null);
        if (!features) return;

        const W = 960;
        const H = 480;
        const colorScale = d3.scalePow().exponent(0.45).domain([0, maxVal]).range([0.15, 0.9]);
        const projection = d3.geoNaturalEarth1().fitExtent([[12, 12], [W - 12, H - 12]], { type: 'FeatureCollection', features });

        const tooltip = document.createElement('div');
        tooltip.className = 'map-tooltip';
        stage.appendChild(tooltip);

        const svg = d3.select(stage).append('svg').attr('viewBox', `0 0 ${W} ${H}`);
        const group = svg.append('g');

        group.selectAll('path')
            .data(features)
            .join('path')
            .attr('class', 'map-country')
            .attr('d', d3.geoPath(projection))
            .attr('fill', d => {
                const val = totals.get(normalizeCountry(d.properties?.name)) || 0;
                return val > 0 ? d3.interpolateGreens(colorScale(val)) : '#e7eadf';
            })
            .on('mouseenter', (_, d) => {
                const name = d.properties?.name || '';
                const val = totals.get(normalizeCountry(name)) || 0;
                tooltip.textContent = val > 0
                    ? `${name}: ${val.toLocaleString('pt-BR')} (${pct(val, grandTotal)}%)`
                    : `${name}: 0`;
                tooltip.style.display = 'block';
            })
            .on('mousemove', (e) => {
                const rect = stage.getBoundingClientRect();
                tooltip.style.left = `${Math.min(e.clientX - rect.left + 12, rect.width - tooltip.offsetWidth - 8)}px`;
                tooltip.style.top = `${Math.max(8, e.clientY - rect.top - 28)}px`;
            })
            .on('mouseleave', () => { tooltip.style.display = 'none'; });

        const zoom = d3.zoom()
            .scaleExtent([1, 8])
            .translateExtent([[0, 0], [W, H]])
            .on('zoom', (e) => {
                group.attr('transform', e.transform);
                group.selectAll('path').style('stroke-width', `${0.6 / e.transform.k}px`);
            });

        svg.call(zoom);
        document.getElementById('btnMapZoomIn').onclick = () => svg.transition().duration(200).call(zoom.scaleBy, 1.5);
        document.getElementById('btnMapZoomOut').onclick = () => svg.transition().duration(200).call(zoom.scaleBy, 1 / 1.5);
        document.getElementById('btnMapReset').onclick = () => svg.transition().duration(250).call(zoom.transform, d3.zoomIdentity);
    }

    function getWorldGeometry() {
        if (!worldGeometryPromise) {
            worldGeometryPromise = fetch(WORLD_ATLAS_URL)
                .then(res => res.json())
                .then(topo => topojson.feature(topo, topo.objects.countries).features
                    .filter(f => f.id !== '010' && f.properties?.name !== 'Antarctica'))
                .catch(err => {
                    worldGeometryPromise = null;
                    throw err;
                });
        }
        return worldGeometryPromise;
    }

    // ==================== Utilidades ====================

    function normalizeCountry(name) {
        const key = String(name || '').trim().toLowerCase();
        return COUNTRY_ALIASES[key] || key;
    }

    function escapeHtml(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function pct(val, total) {
        return total > 0 ? ((val / total) * 100).toFixed(1) : '0.0';
    }

    function fmtCountPct(val, total) {
        return `${val.toLocaleString('pt-BR')} (${pct(val, total)}%)`;
    }

    function hexToRgba(hex, alpha) {
        const n = parseInt(hex.replace('#', ''), 16);
        return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
    }

    function formatLocalInputDate(d) {
        const pad = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    }

    function formatBucketLabel(bucket, granularity) {
        const parts = String(bucket).split('-');
        if (granularity === 'month' && parts.length === 2) return `${parts[1]}/${parts[0].slice(2)}`;
        if (parts.length === 3) return `${parts[2]}/${parts[1]}`;
        return bucket;
    }
})();
