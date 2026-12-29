import {getLocale} from '../../i18n/i18n.js';
import {rateLabel} from '../../modal/snmpPresentation.js';
import {accents} from './styles.js';
import {overlap} from './snapshot.js';

export const tr=(ru,en)=>getLocale().startsWith('en') ? en : ru;
const missing=()=>tr('Нет данных','No data');
const rate=n=>n==null ? missing() : rateLabel(n,tr);
const pct=n=>n==null ? missing() : n.toLocaleString(getLocale(),{maximumFractionDigits:2})+'%';
const stamp=n=>n==null ? missing() : new Date(n*1000).toLocaleString(getLocale());
const state=value=>({
    up:tr('Доступно','Up'),down:tr('Недоступно','Down'),disabled:tr('Отключено','Disabled'),
    monitoring_disabled:tr('Отключено','Disabled'),unknown:missing(),stale:tr('Устарело','Stale'),
    partial:tr('Частично','Partial'),degraded:tr('Деградация','Degraded'),
    administratively_down:tr('Выключен','Admin down'),lower_layer_down:tr('Нижний уровень DOWN','Lower layer down'),
    not_present:tr('Отсутствует','Not present'),snmp_unreachable:tr('SNMP недоступен','SNMP unreachable'),
    initializing:tr('Инициализация','Initializing'),unsupported:tr('Нет поддержки','Unsupported')
})[value] || missing();

export function element(tag,text,cls='') {
    const el=document.createElement(tag);
    el.className=cls;
    if (text!=null) el.textContent=text;
    return el;
}
export function action(label,fn,cls='') {
    const button=element('button',label,cls);
    button.type='button';
    button.onclick=fn;
    return button;
}

export const modes={
    hops:[tr('Минимум переходов','Fewest hops'),tr('Один переход на каждую физическую связь.','One hop per physical link.')],
    speed:[tr('Максимальная скорость','Highest capacity'),tr('Максимум среди минимальных скоростей участков.','Maximize the lowest link capacity.')],
    free:[tr('Максимум свободной полосы','Most available bandwidth'),tr('Минимальный остаток после вычета направленного трафика. Оценка без гарантий.','Lowest capacity minus directional traffic along the path. Estimate only.')],
    load:[tr('Минимальная загрузка','Lowest utilization'),tr('Минимум пиковой загрузки в выбранном направлении.','Minimize peak directional utilization.')],
    edge:[tr('Без общих связей','Edge-disjoint'),tr('Разные физические связи. Допускаются общие устройства.','Separate links. Transit devices may be shared.')],
    node:[tr('Без общих узлов','Node-disjoint'),tr('Разные связи и промежуточные устройства.','Separate links and transit devices.')]
};

export function buildPanel() {
    const root=element('aside',null,'lv-path');
    root.hidden=true;
    const title=tr('Анализ сетевых путей','Network Path Analysis');
    const start=tr('Источник','Source'), end=tr('Назначение','Destination');
    const field=(label,name,attributes='')=>`<label>${label}<input class="form-control form-control-sm" name="${name}" ${attributes}></label>`;
    const check=(name,text,on='')=>`<label class="pa-check"><input type="checkbox" name="${name}" ${on}> ${text}</label>`;
    const options=items=>items.map(([id,label])=>`<option value="${id}">${label}</option>`).join('');
    root.setAttribute('aria-label',title);
    root.innerHTML=`
        <header><strong>${title}</strong><button type="button" data-do="close" aria-label="${tr('Закрыть','Close')}">×</button></header>
        <p>${tr('Анализ выполнен на основе физической топологии. Фактический путь трафика может отличаться.','Analysis is based on physical topology. The actual traffic path may differ.')}</p>
        <form autocomplete="off">
            <div class="pa-ends">
                ${field(start,'start','list="pa-list" required')}
                <button type="button" data-do="swap" aria-label="${tr('Сменить направление','Reverse direction')}">⇄</button>
                ${field(end,'end','list="pa-list" required')}
            </div>
            <datalist id="pa-list"></datalist>
            <div class="pa-modes">
                <label>${tr('Режим поиска','Search mode')}<select name="mode" class="form-select form-select-sm">${options(Object.entries(modes).map(([id,[label]])=>[id,label]))}</select></label>
                <label>${tr('Путей','Paths')}<select name="k" class="form-select form-select-sm"><option>1</option><option selected>3</option><option>5</option><option>10</option></select></label>
            </div>
            <p data-hint></p>
            <details><summary>${tr('Дополнительные параметры','Advanced options')}</summary>
                ${field(tr('Через устройства по порядку','Via devices in order'),'via','list="pa-list"')}
                <div data-via></div>
                ${field(tr('Исключить устройства','Exclude devices'),'excludeNodes','list="pa-list"')}
                <div data-excludeNodes></div>
                ${field(tr('Исключить связи','Exclude links'),'excludeEdges','list="pa-links"')}
                <datalist id="pa-links"></datalist><div data-excludeEdges></div>
                <div class="pa-pair">
                    ${field(tr('Макс. переходов','Hop limit'),'maxHops','type="number" min="1"')}
                    ${field(tr('Мин. Гбит/с','Min Gbps'),'minimum','type="number" min="0" step="any"')}
                    ${field(tr('Макс. загрузка, %','Max utilization, %'),'maximum','type="number" min="0" max="100" step="any"')}
                </div>
                ${check('icmp',tr('Исключить устройства с проблемами ICMP','Exclude ICMP problems'))}
                ${check('down',tr('Исключить связи Down','Exclude down links'))}
                ${check('stale',tr('Исключить устаревшие данные','Exclude stale links'))}
                ${check('strict',tr('Требовать все метрики выбранного режима и фильтров','Require metrics for this mode and filters'))}
                ${check('visible',tr('Только видимые объекты','Visible elements only'))}
            </details>
            <div class="pa-actions"><button class="pa-primary" type="submit">${tr('Найти пути','Find paths')}</button>
                <button type="button" data-do="cancel" hidden>${tr('Отменить','Cancel')}</button>
                <button type="button" data-do="clear">${tr('Очистить','Clear')}</button>
            </div>
        </form>
        <div role="status"></div>
        <div data-output hidden>
            <div data-info></div>
            <div class="pa-actions"><button data-do="fit">${tr('Показать путь целиком','Fit path')}</button>
                <button data-do="all">${tr('Все пути','All paths')}</button>
                <button data-do="compare">${tr('Сравнить','Compare')}</button></div>
            <div class="pa-actions">
                <select name="emphasis" aria-label="${tr('Подсветка','Highlight')}">${options([['all',tr('Все участки','All segments')],['shared',tr('Общие','Shared')],['unique',tr('Независимые','Unshared')]])}</select>
                ${check('limits',tr('Узкие места','Bottlenecks'),'checked')}
                ${check('dim',tr('Приглушить фон','Dim others'))}
                ${check('reveal',tr('Показать скрытые','Reveal hidden'))}
            </div>
            <p data-hidden hidden>${tr('Часть пути скрыта фильтрами, слоями или группами.','Some parts are hidden by filters, layers or groups.')}</p>
            <div data-compare hidden></div><div data-cards></div>
            <div class="pa-actions"><button data-do="csv">CSV</button><button data-do="json">JSON</button><button data-do="png">PNG</button></div>
            <p>${tr('Независимость проверяется по объектам карты. Кабельные трассы, LAG, шасси и питание могут быть общими.','Independence covers map objects only. Ducts, LAGs, chassis and power may be shared.')}</p>
        </div>`;
    return root;
}

const metrics=()=>[
    ['hops',tr('Переходы','Hops')],['speed',tr('Скорость','Capacity'),rate],
    ['free',tr('Свободно ≈','Available ≈'),rate],['load',tr('Макс. загрузка','Peak utilization'),pct],
    ['problems',tr('Проблемы ICMP','ICMP issues')],['issues',tr('Проблемные связи','Link issues')],
    ['unknown',tr('Неполные данные','Missing data')],['staleCount',tr('Устаревшие пробы','Stale samples')],['observed',tr('Старейшая проба','Oldest sample'),stamp]
];

export function comparison(paths,indices) {
    const table=element('table');
    const names=new Map(paths.flatMap(path=>path.devices.map(n=>[n.id,n.name])));
    const rows=[[tr('Путь','Path'),...indices.map(i=>i+1)]];
    for (const [key,label,format=String] of metrics()) rows.push([label,...indices.map(i=>format(paths[i][key]))]);
    const shared=indices.map(i=>overlap(paths[i],indices.filter(j=>i!==j).map(j=>paths[j])));
    rows.push([tr('Общие узлы','Shared devices'),...shared.map(s=>s.nodes.map(id=>names.get(id) || id).join(', ') || '—')],
        [tr('Общие связи','Shared links'),...shared.map(s=>s.edges.join(', ') || '—')]);
    for (const row of rows) {
        const line=table.insertRow();
        row.forEach(value=>line.insertCell().textContent=value);
    }
    return table;
}

export function card(path,i,all,mode,selected,choose,toggle,focus) {
    const box=element('article');
    box.style.setProperty('--route',accents[i]);
    const check=element('input');
    check.type='checkbox';
    check.checked=selected.has(i);
    check.setAttribute('aria-label',tr('Показать путь ','Show path ')+(i+1));
    check.onchange=()=>toggle(i);
    const title=tr('Путь ','Path ')+(i+1);
    const head=element('div',null,'pa-actions');
    head.append(check,action(title+' · '+path.hops+' '+tr('перех.','hops')+' · '+path.devices.length+' '+tr('устр.','devices'),()=>choose(i),'pa-title'));
    const summary=element('div',null,'pa-metrics');
    for (const [key,label,format] of metrics().slice(1,4)) {
        const item=element('span',label);
        item.append(element('strong',format(path[key])));
        summary.append(item);
    }
    const details=element('details');
    details.append(element('summary',tr('Подробности','Details')));
    const other=all.filter(p=>p!==path);
    const common=overlap(path,other);
    const degree=!other.length ? tr('Нет пары','No pair') : common.edges.length ? tr('Общие связи','Shared links')
        : common.nodes.length ? tr('Без общих связей','Edge-disjoint') : tr('Без общих узлов и связей','Node- and edge-disjoint');
    details.append(element('p',modes[mode][1]+' · '+degree));
    if (path.steps.some(s=>s.out.lag || s.into.lag)) {
        details.append(element('p',tr('LAG может объединять несколько физических связей. Ёмкость одного потока не гарантирована.',
            'A LAG may span several physical links. Per-flow capacity is not guaranteed.')));
    }
    const pins=element('div',null,'pa-actions');
    for (const [key,label] of metrics().slice(1,4)) for (const id of path.bottlenecks[key]) {
        pins.append(action(label+' · '+id,()=>focus(id,i)));
    }
    details.append(pins);
    if (path.unknown) details.append(element('p',tr('Границы рассчитаны только для известных значений.','Limits cover known values only.')));
    const port=side=>(side.name || '—')+' · '+state(side.state)+(side.lag ? ' · LAG ('+side.lag.length+')' : '');
    path.devices.forEach((n,j)=>{
        details.append(action(n.name+(n.ip ? ' · '+n.ip : '')+' · ICMP '+state(n.status),()=>focus(n.id,i),'pa-object'));
        const s=path.steps[j];
        if (!s) return;
        const link=action('↓ '+s.id+'   '+port(s.out)+' → '+port(s.into),()=>focus(s.id,i),'pa-object pa-link');
        const source=s.origin==='map' ? tr('карта','map') : s.origin || '—';
        link.append(element('small',rate(s.speed)+' · '+source+' · '+pct(s.load)+' · '+stamp(s.observed)));
        link.append(element('small','TX '+rate(s.out.tx)+' · RX '+rate(s.into.rx)+' · '+tr('свободно ≈ ','available ≈ ')+rate(s.free)));
        if (s.failed || s.stale || s.problem || s.unknown) link.classList.add('pa-warning');
        details.append(link);
    });
    const counts=metrics().slice(4).map(([key,label,format=String])=>label+' '+format(path[key]));
    box.append(head,summary,element('p',counts.join(' · ')),details);
    return box;
}
