/** Select an existing device address or an explicit independent management IP. */
export function managementAddressOptions(addresses,t){
    const unique=[...new Set((addresses || []).filter(value=>typeof value==='string' && value))];
    return [
        {value:'',label:unique.length?t(`Основной IP устройства · ${unique[0]}`,`Primary device IP · ${unique[0]}`):t('Основной IP устройства','Primary device IP')},
        ...unique.map(value=>({value,label:value})),
        {value:'__custom__',label:t('Другой адрес…','Another address…')},
    ];
}

export function createManagementAddressField(value,addresses,t){
    const element=document.createElement('div');element.className='form-label d-block mt-2';
    const caption=document.createElement('label');caption.textContent=t('Адрес для SNMP','SNMP address');caption.htmlFor='snmp-management-address';
    const select=document.createElement('select');select.id=caption.htmlFor;select.className='form-select';
    const options=managementAddressOptions(addresses,t);
    for(const option of options)select.add(new Option(option.label,option.value));
    const input=document.createElement('input');input.name='management_ip';input.type='text';input.className='form-control';input.value=value || '';
    input.setAttribute('aria-label',t('Отдельный Management IP','Custom management IP'));input.placeholder=t('IPv4 или IPv6','IPv4 or IPv6');
    select.value=options.some(option=>option.value===input.value)?input.value:'__custom__';
    input.hidden=select.value!=='__custom__';
    select.addEventListener('change',()=>{
        input.hidden=select.value!=='__custom__';
        input.value=select.value==='__custom__'?'':select.value;
        input.dataset.inherited='false';
        if(!input.hidden)input.focus();
    });
    input.addEventListener('input',()=>{input.dataset.inherited='false';});
    element.append(caption,select,input);
    return {element,input};
}
