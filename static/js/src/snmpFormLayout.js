/** Presentation only: all values still use the existing SNMP configuration API. */
export const accessFields = ['access_allowed','enabled','version','community','username','security_level','auth_protocol','auth_password','priv_protocol','priv_password','context_name','management_ip','port','timeout','retries'];
const pollingFields=['periodic_polling','poll_interval','interface_refresh','max_workers','stale_seconds','retention_days','warning_percent','critical_percent'];

export function visibleAccessFields(version,level){
    const visible=new Set(['access_allowed','enabled','version','management_ip','port','timeout','retries']);
    if(version==='2c')visible.add('community');
    else {
        for(const key of ['username','security_level','context_name'])visible.add(key);
        if(level!=='noAuthNoPriv')for(const key of ['auth_protocol','auth_password'])visible.add(key);
        if(level==='authPriv')for(const key of ['priv_protocol','priv_password'])visible.add(key);
    }
    return visible;
}

/** Shared admin section; device editors retain their compact presentation. */
export function createSnmpPanel(title,note,icon){
    const panel=document.createElement('section');panel.className='settings-section snmp-config-panel';
    const header=document.createElement('div');header.className='settings-section-header';
    const symbol=document.createElement('i');symbol.className=`fas ${icon}`;symbol.setAttribute('aria-hidden','true');
    const heading=document.createElement('h3');heading.textContent=title;header.append(symbol,heading);
    const body=document.createElement('div');body.className='settings-section-body';
    const description=document.createElement('p');description.className='snmp-section-note';description.textContent=note;
    const grid=document.createElement('div');grid.className='snmp-config-fields';
    body.append(description,grid);panel.append(header,body);
    return {panel,grid};
}

export function createSnmpLayout(container,t,global){
    container.className=global?'snmp-fields snmp-settings-grid':'snmp-fields snmp-device-fields';
    const definitions=[
        ['access',t('Доступ к оборудованию','Device access'),t('Версия протокола и учётные данные. Сохранённые секреты не показываются.','Protocol version and credentials. Saved secrets are never displayed.'),'fa-key'],
        ['polling',t('Опрос и статистика','Polling and statistics'),t('Частота измерений, хранение и пороги загрузки.','Measurement frequency, retention and utilization thresholds.'),'fa-chart-line'],
    ];
    if(global)definitions.splice(1,0,['transport',t('Параметры соединения','Connection settings'),t('UDP-порт и ожидание ответа от оборудования.','UDP port and device response timeout.'),'fa-plug']);
    if(global)definitions.push(['scope',t('Разрешённая инфраструктура','Allowed infrastructure'),t('SNMP-запросы разрешены только внутри указанных сетей.','SNMP requests are restricted to these networks.'),'fa-shield-alt']);
    const groups=new Map();
    for(const [key,title,note,icon] of definitions){
        if(global){
            const group=createSnmpPanel(title,note,icon);group.panel.classList.add(`snmp-${key}-panel`);
            container.append(group.panel);groups.set(key,group);
        }else{
            const panel=document.createElement('section');panel.className=`snmp-config-panel snmp-${key}-panel`;
            const heading=document.createElement('h3');const symbol=document.createElement('i');symbol.className=`fas ${icon}`;symbol.setAttribute('aria-hidden','true');heading.append(symbol,document.createTextNode(title));
            const description=document.createElement('p');description.className='snmp-section-note';description.textContent=note;
            const grid=document.createElement('div');grid.className='snmp-config-fields';
            panel.append(heading,description,grid);container.append(panel);groups.set(key,{panel,grid});
        }
    }
    const fieldGroup=key=>global && ['port','timeout','retries'].includes(key)?'transport':accessFields.includes(key)?'access':key==='allowed_networks'?'scope':'polling';
    return {
        append(key,element){element.dataset.snmpField=key;element.classList.add('snmp-config-field');groups.get(fieldGroup(key)).grid.append(element);},
        order(){const orderedAccess=global?['enabled','version','community','username','security_level','context_name','auth_protocol','auth_password','priv_protocol','priv_password','port','timeout','retries']:accessFields;for(const keys of [orderedAccess,pollingFields])for(const key of keys){const field=container.querySelector(`[data-snmp-field="${key}"]`);if(field)field.parentElement.append(field);}
            for(const {panel,grid} of groups.values())panel.hidden=!grid.children.length;},
    };
}

export function updateAccessVisibility(container,individual=true){
    const version=container.querySelector('[name="version"]')?.value || '2c';
    const level=container.querySelector('[name="security_level"]')?.value || 'authPriv';
    const visible=visibleAccessFields(version,level);
    for(const field of container.querySelectorAll('[data-snmp-field]')){
        const key=field.dataset.snmpField;
        field.hidden=accessFields.includes(key) && !visible.has(key);
        for(const input of field.querySelectorAll('input,select'))input.disabled=(!individual && !['management_ip','periodic_polling'].includes(key)) || field.hidden;
    }
}
