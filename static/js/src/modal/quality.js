export function renderTrafficChart(container,items,title,suffix){
    const mirrored=items.map(item=>({...item,v1:item.v1==null?item.v1:-item.v1}));
    const series=[{key:'v0',label:'RX'},{key:'v1',label:'TX'}];
    container.innerHTML=makeSeriesChart(mirrored,series,title,title,suffix,0.01,true,true)
        || '<div class="text-muted py-3">N/A</div>';
    enableChartTooltips(container);
}

/** Отображение статистики качества ICMP в карточке устройства. */
import { t, getLocale } from '../i18n/i18n.js';

function tr(key, fallback) {
    const translated = t(key);
    return translated === key ? fallback : translated;
}
function value(v, suffix = '') {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    const number = new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1 }).format(Number(v));
    return `${number}${suffix}`;
}
function qualityLabel(q) { return tr(`modal.quality.value.${q}`, q); }
function metricLabel(m) { return tr(`modal.quality.metric.${m}`, m); }
function metricClass(status) {
    return status === 'bad' ? 'quality-metric-bad' : status === 'degraded' ? 'quality-metric-degraded' : status === 'good' ? 'quality-metric-good' : 'quality-metric-unknown';
}
function esc(v) {
    return String(v).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
}
function chartTime(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '—';
    return new Intl.DateTimeFormat(getLocale(), { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' }).format(d);
}

function interactivePoints(points, x, top, height, width, left, right, describe) {
    const step = points.length > 1 ? (width-left-right)/(points.length-1) : width-left-right;
    return points.map((point, i) => {
        const start = Math.max(left, x(i)-step/2);
        const end = Math.min(width-right, x(i)+step/2);
        return `<rect x="${start}" y="${top}" width="${end-start}" height="${height}" class="quality-chart-hit" tabindex="0" aria-label="${esc(describe(point))}" data-tooltip="${esc(describe(point))}"/>`;
    }).join('');
}

function enableChartTooltips(chart) {
    chart.querySelectorAll('.quality-chart-frame').forEach(frame => {
        const tooltip = frame.querySelector('.quality-chart-tooltip');
        const hide = () => { tooltip.hidden = true; };
        frame.querySelectorAll('.quality-chart-hit').forEach(hit => {
            const show = () => {
                tooltip.textContent = hit.dataset.tooltip;
                tooltip.hidden = false;
                const frameBox = frame.getBoundingClientRect();
                const hitBox = hit.getBoundingClientRect();
                const half = tooltip.offsetWidth / 2;
                tooltip.style.left = `${Math.max(half + 4, Math.min(hitBox.left + hitBox.width/2 - frameBox.left, frameBox.width - half - 4))}px`;
                tooltip.style.top = `${Math.max(8, hitBox.top - frameBox.top)}px`;
            };
            hit.addEventListener('pointerenter', show);
            hit.addEventListener('focus', show);
            hit.addEventListener('pointerleave', hide);
            hit.addEventListener('blur', hide);
        });
    });
}

function normaliseItems(data) {
    const items = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
    return items.filter(Boolean).map(x => ({ ...x, _time: new Date(x.timestamp).getTime() }))
        .filter(x => Number.isFinite(x._time)).sort((a,b) => a._time - b._time);
}

function makeSeriesChart(items, series, title, aria, suffix, step, preserveGaps = false, mirrored = false) {
    const width=760, height=250, left=58, right=18, top=28, bottom=42;
    const pw=width-left-right, ph=height-top-bottom;
    const points = items.map(item => ({ time:item.timestamp, values:series.map(s => item[s.key] == null ? NaN : Number(item[s.key])) }))
        .filter(p => preserveGaps || p.values.some(Number.isFinite));
    if (!points.length) return '';
    const all=points.flatMap(p=>p.values.filter(Number.isFinite));
    if (!all.length) return '';
    const max=Math.max(...all.map(Math.abs), 1);
    const yMax=Math.max(step, Math.ceil(max/step)*step);
    const x=i=>left+(points.length===1?pw/2:preserveGaps ? ((new Date(points[i].time)-new Date(points[0].time))/(new Date(points[points.length-1].time)-new Date(points[0].time) || 1))*pw : i*pw/(points.length-1));
    const y=v=>mirrored ? top+ph/2-(v/yMax)*ph/2 : top+ph-(v/yMax)*ph;
    const grid=(mirrored?[-1,-.5,0,.5,1]:[0,.25,.5,.75,1]).map(r=>`<line x1="${left}" y1="${y(yMax*r)}" x2="${width-right}" y2="${y(yMax*r)}" class="quality-chart-grid"/><text x="${left-8}" y="${y(yMax*r)+4}" text-anchor="end" class="quality-chart-axis">${Math.abs(yMax*r).toLocaleString(undefined,{maximumFractionDigits:2})}</text>`).join('');
    const lines=series.map((s,si)=>{
        if (preserveGaps) {
            let drawing = false;
            const path = points.map((point,index) => {
                if (!Number.isFinite(point.values[si])) { drawing = false; return ''; }
                const command = drawing ? 'L' : 'M';
                drawing = true;
                return `${command}${x(index).toFixed(1)},${y(point.values[si]).toFixed(1)}`;
            }).join(' ');
            if(mirrored && si<2){
                const areas=[];
                let segment=[];
                const flush=()=>{
                    if(!segment.length)return;
                    const coordinates=segment.map(index=>`L${x(index)},${y(points[index].values[si])}`).join(' ');
                    areas.push(`M${x(segment[0])},${y(0)} ${coordinates} L${x(segment.at(-1))},${y(0)} Z`);
                    segment=[];
                };
                points.forEach((point,index)=>{
                    if(Number.isFinite(point.values[si]))segment.push(index);
                    else flush();
                });
                flush();
                return `<path d="${areas.join(' ')}" class="quality-chart-series-${si}" style="fill:currentColor;opacity:.22"/><path d="${path}" class="quality-chart-line quality-chart-series-${si}" fill="none"/>`;
            }
            return `<path d="${path}" class="quality-chart-line quality-chart-series-${si}" fill="none"/>`;
        }
        const pts=points.map((p,i)=>Number.isFinite(p.values[si])?`${x(i).toFixed(1)},${y(p.values[si]).toFixed(1)}`:null).filter(Boolean).join(' ');
        return pts ? `<polyline points="${pts}" class="quality-chart-line quality-chart-series-${si}" fill="none"/>` : '';
    }).join('');
    const dots=mirrored && points.length>1 ? '' : series.map((s,si)=>points.map((p,i)=>Number.isFinite(p.values[si])?`<circle cx="${x(i)}" cy="${y(p.values[si])}" r="3" class="quality-chart-point quality-chart-series-${si}"><title>${esc(`${s.label}: ${value(p.values[si],suffix)} — ${chartTime(p.time)}`)}</title></circle>`:'').join('')).join('');
    const first=points[0], last=points[points.length-1];
    // Промежуточные подписи по оси времени: раньше показывались только первая
    // и последняя точки — для окна в 24 часа (до ~288 точек) этого мало,
    // чтобы понять, на какое время суток пришёлся конкретный участок графика.
    // Берём умеренное число меток (5), равномерно распределённых по оси, и не
    // дублируем first/last, если шаг совпал с краем.
    const tickCount = Math.min(5, points.length);
    const tickIdx = points.length <= 1 ? [0] : Array.from({length: tickCount}, (_, i) => Math.round(i * (points.length - 1) / (tickCount - 1)));
    const uniqueTickIdx = [...new Set(tickIdx)];
    const labels = uniqueTickIdx.map((i, pos) => {
        const anchor = pos === 0 ? 'start' : pos === uniqueTickIdx.length - 1 ? 'end' : 'middle';
        return `<text x="${x(i).toFixed(1)}" y="${height-12}" text-anchor="${anchor}" class="quality-chart-axis">${esc(chartTime(points[i].time))}</text>`;
    }).join('');
    const legend=series.map((s,i)=>`<span class="quality-chart-legend-item quality-chart-series-${i}"><i></i>${esc(s.label)}</span>`).join('');
    const hits=interactivePoints(points,x,top,ph,width,left,right,p=>`${chartTime(p.time)}\n${series.map((s,i)=>`${s.label}: ${value(mirrored?Math.abs(p.values[i]):p.values[i],suffix)}`).join('\n')}`);
    return `<div class="quality-chart-title">${esc(title)}</div><div class="quality-chart-legend">${legend}</div><div class="quality-chart-frame"><svg viewBox="0 0 ${width} ${height}" class="quality-chart-svg" role="img" aria-label="${esc(aria)}">${grid}${lines}${dots}${labels}<text x="14" y="${top+ph/2}" transform="rotate(-90 14 ${top+ph/2})" text-anchor="middle" class="quality-chart-axis">${esc(suffix.trim())}</text>${hits}</svg><div class="quality-chart-tooltip" role="status" hidden></div></div>`;
}

function makeLossChart(items) {
    const points=items.map(x=>({time:x.timestamp,value:Number(x.loss_percent)})).filter(x=>Number.isFinite(x.value));
    if(!points.length) return '';
    const width=760,height=190,left=58,right=18,top=24,bottom=40,pw=width-left-right,ph=height-top-bottom;
    const max=Math.max(5,Math.ceil(Math.max(...points.map(x=>x.value))/5)*5);
    const x=i=>left+(points.length===1?pw/2:i*pw/(points.length-1)), y=v=>top+ph-(v/max)*ph;
    const grid=[0,.5,1].map(r=>`<line x1="${left}" y1="${y(max*r)}" x2="${width-right}" y2="${y(max*r)}" class="quality-chart-grid"/><text x="${left-8}" y="${y(max*r)+4}" text-anchor="end" class="quality-chart-axis">${(max*r).toFixed(0)}%</text>`).join('');
    const line=points.map((p,i)=>`${x(i)},${y(p.value)}`).join(' ');
    const dots=points.map((p,i)=>`<circle cx="${x(i)}" cy="${y(p.value)}" r="3" class="quality-chart-point quality-chart-loss"><title>${esc(`${tr('modal.quality.loss','Потери')}: ${value(p.value,' %')} — ${chartTime(p.time)}`)}</title></circle>`).join('');
    const lossTickCount = Math.min(5, points.length);
    const lossTickIdx = points.length <= 1 ? [0] : Array.from({length: lossTickCount}, (_, i) => Math.round(i * (points.length - 1) / (lossTickCount - 1)));
    const lossLabels = [...new Set(lossTickIdx)].map((i, pos, arr) => {
        const anchor = pos === 0 ? 'start' : pos === arr.length - 1 ? 'end' : 'middle';
        return `<text x="${x(i).toFixed(1)}" y="${height-12}" text-anchor="${anchor}" class="quality-chart-axis">${esc(chartTime(points[i].time))}</text>`;
    }).join('');
    const hits=interactivePoints(points,x,top,ph,width,left,right,p=>`${chartTime(p.time)}\n${tr('modal.quality.loss','Потери')}: ${value(p.value,' %')}`);
    return `<div class="quality-chart-title">${esc(tr('modal.quality.lossChartTitle','Потери пакетов'))}</div><div class="quality-chart-frame"><svg viewBox="0 0 ${width} ${height}" class="quality-chart-svg" role="img" aria-label="${esc(tr('modal.quality.lossChartLabel','График потерь пакетов'))}">${grid}<polyline points="${line}" class="quality-chart-line quality-chart-loss" fill="none"/>${dots}${lossLabels}${hits}</svg><div class="quality-chart-tooltip" role="status" hidden></div></div>`;
}

function renderCharts(chart, data, current) {
    // The chart is a pure time series of persisted 5-minute aggregates.
    // `live` is used by the metric cards, but it is NOT a chart point:
    // otherwise the last history point + current snapshot looks like a
    // second "24 hour" aggregate. A 24h view must contain only the
    // DeviceQualityHistory rows returned by the API (up to ~288 points).
    const items = normaliseItems(data);

    if (!items.length) {
        chart.innerHTML = `<div class="text-muted py-4 text-center">${esc(tr('modal.quality.noChartData','Нет данных для графика'))}</div>`;
        return;
    }

    const main = makeSeriesChart(items, [
        {key:'latency_avg_ms', label:tr('modal.quality.latency','Задержка')},
        {key:'jitter_ms', label:tr('modal.quality.jitterShort','Джиттер')}
    ], tr('modal.quality.chartTitle','Задержка и джиттер за 24 часа'),
       tr('modal.quality.chartLabel','График качества'), ' ms', 10);

    chart.innerHTML = main + makeLossChart(items) +
        `<div class="quality-chart-caption">${esc(tr('modal.quality.chartPeriod','Одна точка = один 5-минутный агрегат мониторинга'))}` +
        ` · ${esc(tr('modal.quality.chartPoints','Точек'))}: ${items.length}</div>`;
    enableChartTooltips(chart);
}

export function renderQualityPreview(container, data, current = null) {
    renderCharts(container, data, current);
}

export function renderDeviceQuality(data, current=null) {
    const summary=document.getElementById('device-quality-summary'), chart=document.getElementById('device-quality-chart');
    if(!summary||!chart) return;
    const latest=current && current.quality_status && current.quality_status!=='unknown' ? {
        quality:current.quality_status, latency_avg_ms:current.quality_latency_ms, jitter_ms:current.quality_jitter_ms, loss_percent:current.quality_loss_percent, metric_status:current.quality_metric_status
    } : data?.latest;
    if(!latest){ summary.innerHTML=`<div class="text-muted">${esc(tr('modal.quality.noData','Нет накопленной статистики'))}</div>`; chart.innerHTML=''; return; }

    // IMPORTANT: metric status belongs to the same snapshot as the numbers.
    // Do not take statuses from an older history row when current live values
    // are shown in the card.
    const statuses=latest.metric_status || current?.quality_metric_status || data?.metric_status || {};
    const reasons=Object.entries(statuses).filter(([,s])=>s==='bad'||s==='degraded').map(([m,s])=>`${metricLabel(m)}: ${qualityLabel(s)}`);
    const reasonText=reasons.length?reasons.join(', '):tr('modal.quality.noProblems','Проблем по отдельным метрикам не обнаружено');
    const card=(m,v,suffix)=>`<div class="quality-metric-card ${metricClass(statuses[m])}"><strong>${esc(metricLabel(m))}</strong><div class="quality-metric-value">${value(v,suffix)}</div><small>${esc(qualityLabel(statuses[m]||'unknown'))}</small></div>`;
    summary.innerHTML=`<div class="quality-metrics">${card('latency',latest.latency_avg_ms,' ms')}${card('jitter',latest.jitter_ms,' ms')}${card('loss',latest.loss_percent,' %')}</div><div class="quality-summary"><strong>${esc(tr('modal.quality.status','Качество'))}: ${esc(qualityLabel(latest.quality))}</strong><span>${esc(reasonText)}</span></div>`;
    renderCharts(chart,data,current);
}

export function clearDeviceQuality(){
    const s=document.getElementById('device-quality-summary'), c=document.getElementById('device-quality-chart');
    if(s)s.innerHTML=''; if(c)c.innerHTML='';
}

export async function loadDeviceQuality(deviceId,hours=24,current=null,preloaded=null,isCurrent=()=>true){
    if(!deviceId)return;
    if(!isCurrent())return;
    // Render details immediately, then ALWAYS fetch the dedicated history endpoint.
    if(preloaded) renderDeviceQuality(preloaded,current);
    try{
        const response=await fetch(`/api/device/${deviceId}/quality?hours=${hours}`,{cache:'no-store'});
        if(!response.ok)throw new Error(`quality request failed: ${response.status}`);
        const data=await response.json();
        if(isCurrent())renderDeviceQuality(data,current);
    }catch(err){
        if(!isCurrent())return;
        Logger.error('Ошибка загрузки статистики качества:',err);
        if(!preloaded){
            const summary=document.getElementById('device-quality-summary');
            if(summary)summary.innerHTML=`<div class="text-danger">${esc(tr('common.loadError','Не удалось загрузить данные'))}</div>`;
        }
    }
}


export function renderMetricChart(container, items, series, title, suffix, step = 1) {
    container.innerHTML = makeSeriesChart(items, series, title, title, suffix, step, true)
        || `<div class="text-muted py-3">${esc(tr('modal.quality.noChartData','Нет данных для графика'))}</div>`;
    enableChartTooltips(container);
}
