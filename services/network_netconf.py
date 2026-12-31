"""Read-only RFC 6241 base:1.0 client for RFC 8343 / RFC 8344 interface inventory."""
from ipaddress import ip_interface
from time import monotonic
from defusedxml.ElementTree import fromstring

BASE="urn:ietf:params:xml:ns:netconf:base:1.0"
CAP="urn:ietf:params:netconf:base:1.0"
IF="urn:ietf:params:xml:ns:yang:ietf-interfaces"
IP="urn:ietf:params:xml:ns:yang:ietf-ip"
END=b"]]>]]>"
HELLO=f'<hello xmlns="{BASE}"><capabilities><capability>{CAP}</capability></capabilities></hello>'
GET=f'<rpc xmlns="{BASE}" message-id="1"><get><filter type="subtree"><interfaces xmlns="{IF}"/></filter></get></rpc>'


def inventory(data,dataset):
    from services.network_adapters import address
    doc=fromstring(data,forbid_dtd=True)
    if doc.tag!=f"{{{BASE}}}rpc-reply" or doc.get("message-id")!="1":
        raise ValueError("wrong_reply")
    if doc.find(f"{{{BASE}}}rpc-error") is not None:
        raise ValueError("rpc_error")
    root=doc.find(f"{{{BASE}}}data/{{{IF}}}interfaces")
    if root is None:
        raise ValueError("missing_model")
    rows=[]
    for port in root.findall(f"{{{IF}}}interface"):
        attrs={field.tag.split("}")[-1]:field.text for field in port if field.tag.startswith("{"+IF+"}")}
        name=attrs["name"]
        if dataset=="interfaces":
            rows.append(dict(name=name,description=attrs.get("description"),if_index=int(attrs["if-index"]) if attrs.get("if-index") else None,
                             mac=attrs.get("phys-address"),speed_bps=int(attrs["speed"]) if attrs.get("speed") else None,
                             type=attrs.get("type"),admin=attrs.get("admin-status"),oper=attrs.get("oper-status")))
            continue
        for family in ("ipv4","ipv6"):
            section=port.find(f"{{{IP}}}"+family)
            if section is None:
                continue
            for entry in section.findall(f"{{{IP}}}"+("address" if dataset=="addresses" else "neighbor")):
                ip=address(entry.findtext(f"{{{IP}}}ip"))
                item=dict(interface=name,ip=ip)
                if dataset=="addresses":
                    bits=entry.findtext(f"{{{IP}}}prefix-length") or entry.findtext(f"{{{IP}}}netmask")
                    item["prefix"]=str(ip_interface(f"{ip}/{bits}").network)
                else:
                    item.update(mac=entry.findtext(f"{{{IP}}}link-layer-address"),state=entry.findtext(f"{{{IP}}}state"))
                rows.append(item)
    if not rows:
        raise ValueError("missing_model")
    return rows


def read(client,dataset,timeout,check):
    if dataset not in ("capabilities","interfaces","addresses","neighbors"):
        raise NotImplementedError
    with client.get_transport().open_session(timeout=timeout) as channel:
        channel.settimeout(timeout)
        channel.invoke_subsystem("netconf")
        deadline=monotonic()+timeout
        def exchange(message):
            channel.sendall(message.encode()+END)
            data=bytearray()
            while not data.endswith(END):
                check()
                if monotonic()>deadline:
                    raise TimeoutError
                chunk=channel.recv(65536)
                if not chunk or len(data)+len(chunk)>8*1024*1024:
                    raise ValueError("partial_cli")
                data.extend(chunk)
            return bytes(data[:-len(END)])
        hello=fromstring(exchange(HELLO),forbid_dtd=True)
        caps=[c.text or "" for c in hello.findall(f"{{{BASE}}}capabilities/{{{BASE}}}capability")]
        if hello.tag!=f"{{{BASE}}}hello" or CAP not in caps or not hello.findtext(f"{{{BASE}}}session-id"):
            raise NotImplementedError
        if not any(c.split("?")[0]==IF for c in caps):
            raise NotImplementedError
        if dataset=="capabilities":
            return [dict(platform="netconf",interfaces=True,ip=any(c.split("?")[0]==IP for c in caps))]
        if dataset!="interfaces" and not any(c.split("?")[0]==IP for c in caps):
            raise NotImplementedError
        return inventory(exchange(GET),dataset)
