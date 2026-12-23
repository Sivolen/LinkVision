import { readFile, writeFile, readdir } from 'node:fs/promises';
import { bounds, rectangle, visualRectangle, crosses, routeSegments, throughRectangle } from '../static/js/src/map/smartLayout/packing.js';
const out='artifacts/library-layout';
const rows=JSON.parse(await readFile(out+'/metrics.json'));
for(const row of rows){
    if(row.error||row.timeoutMs)continue;
    const topology=JSON.parse(await readFile(`${out}/${row.name}.topology.json`));
    const {result}=JSON.parse(await readFile(`${out}/${row.name}.${row.mode}.json`));
    const nodes=topology.nodes.filter(n=>!n.shape&&n.visible!==false);
    const byId=new Map(nodes.map(n=>[n.id,n]));
    const position=n=>result.positions[n.id]||n;
    const paths=topology.edges.filter(e=>byId.has(e.source)&&byId.has(e.target)).map(e=>{
        const segments=routeSegments(position(byId.get(e.source)),position(byId.get(e.target)),e.manual?.points?.length?e.manual:undefined);
        return {...e,segments,length:segments.reduce((sum,[a,b])=>sum+Math.hypot(a.x-b.x,a.y-b.y),0)};
    });
    let crossings=0,edgeNode=0,edgeCard=0;
    for(let i=0;i<paths.length;i++){
        const a=paths[i];
        for(let j=i+1;j<paths.length;j++){
            const b=paths[j];
            if(a.source===b.source||a.source===b.target||a.target===b.source||a.target===b.target)continue;
            if(a.segments.some(([p,q])=>b.segments.some(([r,s])=>crosses(p,q,r,s))))crossings++;
        }
        for(const n of nodes)if(n.id!==a.source&&n.id!==a.target){
            const p=position(n),body=rectangle(n,p);
            if(a.segments.some(([x,y])=>throughRectangle(x,y,body)))edgeNode++;
            if(n.label){const box=rectangle(n.label,{x:p.x+n.label.x,y:p.y+n.label.y});
                if(a.segments.some(([x,y])=>throughRectangle(x,y,box)))edgeCard++;}
        }
    }
    const area=bounds(nodes.map(n=>visualRectangle(n,position(n))));
    row.exact={physicalLinks:paths.length,deviceCount:nodes.length,coordinateCount:Object.keys(result.positions).length,
        crossings,edgeNode,edgeCard,area:area.w*area.h,width:area.w,height:area.h,aspect:Math.max(area.w/area.h,area.h/area.w),
        meanLength:paths.reduce((sum,p)=>sum+p.length,0)/Math.max(1,paths.length),maxLength:Math.max(0,...paths.map(p=>p.length))};
}
await writeFile(out+'/metrics-exact.json',JSON.stringify(rows,null,2));
const n=(v,d=0)=>Number.isFinite(v)?v.toFixed(d):'—';
const table=['| Карта | Движок | мс | Apply | Карточки¹ | Пересечения² | Через устройства | Через карточки | Площадь | Пропорции | Средняя / макс. связь |',
    '|---|---|---:|---|---:|---:|---:|---:|---:|---:|---:|',
    ...rows.map(r=>`| ${r.name} | ${r.mode} | ${r.timeoutMs?'TIMEOUT 60000':n(r.elapsedMs)} | ${r.applicable?'да':'нет'} | ${n(r.metrics?.labelOverlaps)} | ${n(r.exact?.crossings)} | ${n(r.exact?.edgeNode)} | ${n(r.exact?.edgeCard)} | ${n(r.exact?.area)} | ${n(r.exact?.aspect,2)} | ${n(r.exact?.meanLength)} / ${n(r.exact?.maxLength)} |`)];
await writeFile(out+'/METRICS.md',`# Фактические измерения\n\nОдин прогон каждого сочетания, seed 42, лимит 60 с, Node ${process.version}. Время включает адаптер, расчёт и штатную диагностику. Это не медиана и не время HTTP/рендеринга.\n\n${table.join('\n')}\n\n¹ Наложения карточек из штатной диагностики; иконки и карточки учитываются раздельно в metrics-exact.json (metrics.overlaps / labelOverlaps / deviceLabelOverlaps).\n\n² Дополнительный полный перебор всех физических рёбер, без выборки. Параллельные физические связи учитываются отдельно. Рёбра с общим концом не считаются пересечением. Длины и препятствия измерены по сохранённым ручным маршрутам, либо по прямой между центрами. Это не подсчёт пикселей отрисованных кривых. Штатный интерфейс по-прежнему использует выборку для больших графов.\n\nПлощадь и пропорции учитывают карточки. Граф не менялся ни в одном успешном расчёте. Полные исходные данные, координаты, предупреждения и метрики сохранены рядом.\n`);
const modes=['fcose','elk-stress','cise','cose-bilkent','cose'];
await writeFile(out+'/index.html',`<!doctype html><html lang="ru"><meta charset="utf-8"><title>LinkVision — сравнение библиотек</title><style>body{font:16px system-ui;margin:24px;background:#edf1f6;color:#172033}select{font:inherit;padding:8px}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(480px,1fr));gap:16px}img{width:100%;background:white}article{background:white;padding:12px}p{max-width:1000px}</style><h1>LinkVision — библиотечные алгоритмы</h1><p>146 и 393: настоящий HTTP-редактор LinkVision с тестовой БД, штатные карточки и лабораторная иконка устройства. Одинаковый viewport 1440×1100 и zoom 0.18 либо 0.65. Остальные карты: штатный рендерер и HTML-карточки в браузерной лаборатории, viewport 1600×1000, zoom 0.4 либо 0.05. Эти серии между собой не сравнивать по масштабу.</p><p><a href="REPORT-RU.md">Отчёт</a> · <a href="METRICS.md">Метрики</a> · <a href="metrics-exact.json">Все данные JSON</a></p><label>Карта <select id="map"><option>146</option><option>393</option><option>393-groups</option><option>500</option><option>600</option><option>1000</option><option>1000-dense</option></select></label> <label>Вид <select id="view"><option value="overview">Общий план</option><option value="detail">Карточки / детали</option></select></label><main></main><script>const modes=${JSON.stringify(modes)};function show(){const map=document.getElementById('map').value,view=document.getElementById('view').value;document.querySelector('main').innerHTML=modes.map(mode=>{const real=['146','393'].includes(map);const src=real?'http'+map+'-'+mode+'/'+(view==='overview'?'real-applied-equal.png':'real-star-detail-light.png'):'browser/'+map+'.'+mode+'.'+view+'.png';return '<article><h2>'+mode+'</h2><a href="'+src+'"><img src="'+src+'" loading="lazy" onerror="this.outerHTML=\'<p>Расчёт превысил лимит времени; результата нет.</p>\'"></a></article>';}).join('');}document.getElementById('map').onchange=show;document.getElementById('view').onchange=show;show();</script></html>`);
console.log('Exact metrics and gallery:',rows.length);
