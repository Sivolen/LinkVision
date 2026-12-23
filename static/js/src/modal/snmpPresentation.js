/** Shared RU/EN monitoring values. Missing metrics are never rendered as zero. */
export const stateLabel = (state, t) => ({
    degraded:t('LAG деградировал','LAG degraded'), up:t('Доступен','Up'), down:t('Недоступен','Down'),
    administratively_down:t('Выключен администратором','Administratively down'),
    monitoring_disabled:t('Мониторинг отключён','Monitoring disabled'), initializing:t('Первый замер','Initializing'),
    stale:t('Данные устарели','Stale data'), snmp_unreachable:t('SNMP недоступен','SNMP unreachable'),
    unsupported:t('Не поддерживается','Unsupported'), unknown:t('Неизвестно','Unknown'),
    dormant:t('Ожидание','Dormant'), lower_layer_down:t('Нижний уровень недоступен','Lower layer down'),
    testing:t('Тестирование','Testing'), not_present:t('Интерфейс отсутствует','Interface not present'),
    no_data:t('Нет данных','No data'), mixed:t('Несколько состояний','Multiple states'),
})[state] || t('Неизвестно','Unknown');

const metricFormatter = new Intl.NumberFormat(undefined,{maximumFractionDigits:2});
export const formatMetric = value => value == null || !Number.isFinite(value) ? 'N/A' : metricFormatter.format(value);
export function rateLabel(value,t) {
    if(value == null || !Number.isFinite(value))return 'N/A';
    const power=value>=1e12?4:value>=1e9?3:value>=1e6?2:value>=1e3?1:0;
    return `${formatMetric(value/1000**power)} ${[t('бит/с','bps'),t('Кбит/с','Kbps'),t('Мбит/с','Mbps'),t('Гбит/с','Gbps'),t('Тбит/с','Tbps')][power]}`;
}

export function renderStateTimeline(container,data,t){
    container.replaceChildren();
    const heading=document.createElement('p');heading.className='small mt-2';
    heading.textContent=data.aggregated?t('Обзор наблюдений по интервалам. Возможны пропуски внутри интервалов; выберите меньший период для точных переходов.','Observation overview by interval. Gaps may exist within intervals; choose a shorter period for exact transitions.'):t('Состояния интерфейса; пустые участки означают отсутствие актуальных данных.','Interface states; empty intervals indicate missing current data.');
    const track=document.createElement('div');track.className='snmp-state-track';
    track.setAttribute('role','group');track.setAttribute('aria-label',t('История состояний','State history'));
    const details=document.createElement('output');details.className='small d-block mt-1';details.setAttribute('aria-live','polite');
    const segments=data.segments || [], total=segments.length?segments.at(-1).end-segments[0].start:0;
    const labels=new Set();
    for(const segment of segments){
        const band=document.createElement('button');band.type='button';
        band.className='snmp-state-band';band.dataset.state=segment.state;
        band.style.flexGrow=String(Math.max(0,segment.end-segment.start));
        band.style.flexBasis=total?'0':'auto';
        const observations=segment.observations?Object.entries(segment.observations).map(([state,count])=>`${stateLabel(state,t)}: ${count}`).join(', '):'';
        const caption=`${stateLabel(segment.state,t)} · ${new Date(segment.start*1000).toLocaleString()} — ${new Date(segment.end*1000).toLocaleString()}${observations?' · '+observations:''}`;
        band.title=caption;band.setAttribute('aria-label',caption);
        band.addEventListener('mouseenter',()=>{details.textContent=caption;});
        band.addEventListener('focus',()=>{details.textContent=caption;});
        track.append(band);labels.add(segment.state);
    }
    const legend=document.createElement('div');legend.className='snmp-state-legend small';
    for(const state of labels){const label=document.createElement('span');label.dataset.state=state;label.textContent=stateLabel(state,t);legend.append(label);}
    container.append(heading,track,details,legend);
}

export function renderLiveMetrics(output,metrics,t){
    output.replaceChildren(); output.className='snmp-live-metrics mt-2';
    const admin=metrics.admin_status===1?t('Включён','Enabled'):metrics.admin_status===2?t('Выключен','Disabled'):metrics.admin_status===3?t('Тестирование','Testing'):'N/A';
    const oper=({1:'up',2:'down',3:'testing',4:'unknown',5:'dormant',6:'not_present',7:'lower_layer_down'})[metrics.oper_status];
    const source=metrics.source==='members'?t('Участники LAG','LAG members'):metrics.lag?t('Счётчики LAG','LAG counters'):t('Счётчики интерфейса','Interface counters');
    const pair=(a,b)=>`${formatMetric(a)} / ${formatMetric(b)}`;
    const rows=[
        [t('Состояние данных','Data status'),stateLabel(metrics.state,t)],
        [t('Скорость интерфейса','Interface speed'),rateLabel(metrics.speed_bps,t)],
        [t('Админ. / Опер.','Admin / Oper'),`${admin} / ${oper?stateLabel(oper,t):'N/A'}`],
        ['RX / TX',`${rateLabel(metrics.rx_bps,t)} / ${rateLabel(metrics.tx_bps,t)}`],
        [t('Загрузка RX / TX','RX / TX utilization'),`${pair(metrics.rx_percent,metrics.tx_percent)} %`],
        [t('Ошибки RX / TX','RX / TX errors'),pair(metrics.in_errors,metrics.out_errors)],
        [t('Отброшено RX / TX','RX / TX discards'),pair(metrics.in_discards,metrics.out_discards)],
        [t('Последний успешный опрос','Last successful poll'),metrics.last_success?new Date(metrics.last_success*1000).toLocaleString():'N/A'],
        [t('Источник','Source'),metrics.last_success?source:'N/A'],
    ];
    for(const [name,value] of rows){const label=document.createElement('dt'),content=document.createElement('dd');label.textContent=name;content.textContent=value;output.append(label,content);}
    const note=document.createElement('small');note.className='snmp-metric-note';
    note.textContent=t('Ошибки и отбросы — прирост за интервал измерения. RX/TX показаны относительно выбранного устройства.','Errors and discards are increments over the measurement interval. RX/TX are relative to the selected device.');output.append(note);
}

export function renderConnectionResult(output,result,t){
    output.replaceChildren();
    const list=document.createElement('dl');list.className='snmp-live-metrics';
    const rows=[
        [t('Проверка SNMP','SNMP check'),result.success?t('Подключение установлено','Connected'):t('Ошибка','Failed')],
        [t('Версия / настройки','Version / settings'),`${result.version || 'N/A'} / ${result.source==='individual'?t('Индивидуальные','Individual'):t('Глобальные','Global')}`],
        [t('Время ответа','Response time'),`${formatMetric(result.response_ms)} ${t('мс','ms')}`],
        ['sysName',result.sysName ?? 'N/A'],['sysDescr',result.sysDescr ?? 'N/A'],
        ['sysObjectID',result.sysObjectID ?? 'N/A'],['sysUpTime',result.sysUpTime ?? 'N/A'],
        [t('Последняя успешная проверка','Last successful check'),result.last_success?new Date(result.last_success).toLocaleString():'N/A'],
    ];
    for(const [name,value] of rows){const term=document.createElement('dt'),description=document.createElement('dd');term.textContent=name;description.textContent=value;list.append(term,description);}
    output.append(list);
}
