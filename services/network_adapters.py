"""Read-only operations. Only literal templates and canonical parameters reach exec_command."""
import asyncio
import io
import re
import socket
from ipaddress import ip_address, ip_interface, ip_network
from time import monotonic

from services.snmp_client import request
from services.snmp_interfaces import discover

GLOBAL = "global"
PLATFORMS = {
    "netconf": None,
    "snmp": r".+",
    "ce": r"CloudEngine|CE(?:68|88)\d+",
    "s": r"S(?:57|67)\d+",
    "ios": r"Cisco IOS Software",
    "xe": r"Cisco IOS XE Software",
    "ros7": r"version:\s*7\.",
}


def context(value):
    if not isinstance(value,str) or not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}",value):
        raise ValueError("invalid_vrf")
    return value


def address(value):
    if not isinstance(value,str) or "%" in value:
        raise ValueError("invalid_address")
    return str(ip_address(value))


def route(prefix, protocol, hops, **attrs):
    kind = {"C":"connected","L":"local","S":"static","O":"ospf","B":"bgp","D":"eigrp",
            "I":"isis","R":"rip","direct":"connected","connected":"connected","static":"static",
            "ospf":"ospf","bgp":"bgp","isis":"isis","rip":"rip"}.get(protocol,protocol)
    for hop in hops:
        if hop.get("ip"):
            hop["ip"]=address(hop["ip"])
        if (hop.get("interface") or "").lower() in ("null0","discard","blackhole"):
            kind="blackhole"
    if not isinstance(protocol,str) or len(protocol)>48:
        raise ValueError("unknown_format")
    return dict(prefix=str(ip_network(prefix,strict=False)),protocol=protocol,kind=kind,
                hops=hops,selected=True,**attrs)


def cidr_inventory(base,values):
    """RFC 4292. Index fields include a variable-length policy OID before next hop."""
    groups={}
    for oid,index in values.items():
        if not oid.startswith(base+".7."):
            continue
        suffix=oid[len(base)+3:]
        family,size,*tail=map(int,suffix.split("."))
        if (family,size) not in ((1,4),(2,16)) or len(tail)<size+4:
            raise ValueError("bad_index")
        dest=ip_address(bytes(tail[:size]))
        bits,policy_len=tail[size:size+2]
        policy=tuple(tail[size+2:size+2+policy_len])
        via_type,length,*octets=tail[size+2+policy_len:]
        if (via_type,length) not in ((0,0),(1,4),(2,16)) or len(octets)!=length:
            raise ValueError("bad_index")
        if int(values[base+".17."+suffix])!=1:
            continue
        kind=int(values[base+".8."+suffix])
        proto=int(values[base+".9."+suffix])
        metric=int(values.get(base+".12."+suffix,-1))
        key=(str(ip_network((dest,bits))),kind,proto,metric,policy)
        via=ip_address(bytes(octets)) if octets else None
        groups.setdefault(key,[]).append(dict(ip=str(via) if via and not via.is_unspecified else None,
                                              interface="#"+str(index)))
    if not groups:
        raise ValueError("partial_cli")
    return [dict(route(prefix,{2:"local",3:"static",8:"rip",13:"ospf",14:"bgp",19:"isis"}.get(proto,str(proto)),
                       hops,metric=metric if metric>=0 else None),
                 kind={2:"reject",3:"connected",4:"remote",5:"blackhole"}.get(kind,str(kind)),selected=kind in (2,3,4,5))
            for (prefix,kind,proto,metric,policy),hops in groups.items()]


async def generic(config, dataset):
    if dataset=="interfaces":
        return await discover(config)
    if dataset=="capabilities":
        value=await request(config,["1.3.6.1.2.1.1.1.0"])
        if not value or not any(value.values()):
            raise ValueError("partial_cli")
        if not value or not any(value.values()):
            raise ValueError("partial_cli")
        return [{"system":str(next(iter(value.values())))[:255]}]
    if dataset=="addresses":
        base="1.3.6.1.2.1.4.20.1"
        values=await request(config,[base],operation="walk")
        result=[]
        for oid,index in values.items():
            if oid.startswith(base+".2."):
                ip=oid[len(base)+3:]
                interface=ip_interface(f"{ip}/{values[base+'.3.'+ip]}")
                result.append(dict(ip=str(interface.ip),prefix=str(interface.network),if_index=int(index),vrf=GLOBAL))
        return result
    if dataset=="neighbors":
        base="1.3.6.1.2.1.4.35.1"
        values=await request(config,[base],operation="walk",raw=True)
        result=[]
        for oid,mac in values.items():
            if oid.startswith(base+".4."):
                suffix=oid[len(base)+3:]
                index,af,size,*octets=map(int,suffix.split("."))
                if (af,size) not in ((1,4),(2,16)) or len(octets)!=size:
                    raise ValueError("bad_neighbor")
                result.append(dict(ip=str(ip_address(bytes(octets))),mac=bytes(mac).hex(":"),
                                   if_index=index,vrf=GLOBAL,state=str(values.get(base+".6."+suffix,""))))
        return result
    if dataset=="rib":
        base="1.3.6.1.2.1.4.24.7.1"
        records=await request(config,[base],operation="walk")
        if records:
            return cidr_inventory(base,records)
        base="1.3.6.1.2.1.4.24.4.1"
        values=await request(config,[base],operation="walk")
        grouped={}
        for oid,index in values.items():
            if not oid.startswith(base+".5."):
                continue
            suffix=oid[len(base)+3:]
            parts=suffix.split(".")
            if len(parts)!=13:
                raise ValueError("bad_index")
            prefix=".".join(parts[:4])+"/"+ ".".join(parts[4:8])
            kind=int(values[base+".6."+suffix])
            proto=int(values[base+".7."+suffix])
            metric=int(values.get(base+".11."+suffix,-1))
            key=(prefix,kind,proto,metric)
            ip=".".join(parts[-4:])
            grouped.setdefault(key,[]).append(dict(ip=None if ip=="0.0.0.0" else ip,interface="#"+str(index)))
        if not grouped:
            raise ValueError("partial_cli")
        return [dict(route(prefix,{2:"local",3:"static",8:"rip",13:"ospf",14:"bgp"}.get(proto,str(proto)),
                           hops,metric=metric if metric>=0 else None),
                     kind={2:"reject",3:"connected",4:"remote"}.get(kind,str(kind)),selected=kind in (2,3,4))
                for (prefix,kind,proto,metric),hops in grouped.items()]
    raise NotImplementedError


def command(platform,dataset,vrf,target):
    suffix="" if vrf==GLOBAL else " "+context(vrf)
    dest=" "+address(target) if target else ""
    if platform in ("ios","xe"):
        if dataset=="fib" and not dest:
            return "show ip cef"+(" vrf"+suffix if suffix else "")
        if dataset=="rib":
            return ("show ipv6 route" if ":" in target else "show ip route")+(" vrf"+suffix if suffix else "")+dest
        if not suffix:
            return {"capabilities":"show version","vrfs":"show vrf","addresses":"show ip interface brief",
                    "neighbors":"show ip arp"}[dataset]
    if platform in ("ce","s"):
        if dataset=="rib":
            return ("display ipv6 routing-table" if ":" in target else "display ip routing-table")+(" vpn-instance"+suffix if suffix else "")+dest
        if not suffix:
            return {"capabilities":"display version","vrfs":"display ip vpn-instance",
                    "addresses":"display ip interface brief","neighbors":"display arp"}[dataset]
    if platform=="ros7":
        if dataset=="rib" and not dest:
            return "/ip/route/print detail without-paging where routing-table="+("main" if not suffix else suffix.strip())
        if not suffix:
            return {"capabilities":"/system/resource/print","addresses":"/ip/address/print detail without-paging",
                    "vrfs":"/routing/table/print detail without-paging","neighbors":"/ip/arp/print detail without-paging"}[dataset]
    raise NotImplementedError


def parse(platform,dataset,output,vrf=GLOBAL):
    if re.search(r"(?i)--+\s*more|more:|\x08|invalid input|unknown command|unrecognized command|permission denied|syntax error|^\s*[%^]",output,re.M):
        raise ValueError("partial_cli")
    if dataset=="capabilities":
        if not re.search(PLATFORMS[platform],output,re.I) or (platform=="ios" and "IOS XE" in output):
            raise ValueError("platform_mismatch")
        version=re.search(r"(?i)version\s*:?\s*([\w.()\-]+)",output)
        return [{"platform":platform,"version":version[1] if version else None}]
    if not output.endswith("\n"):
        raise ValueError("partial_cli")
    if dataset=="fib":
        return parse_cef(output)
    if dataset=="rib" and platform in ("ios","xe") and output.lstrip().startswith("Routing entry for "):
        return parse_ios_lookup(output)
    rows=[]
    legend=False
    for line in output.splitlines():
        line=line.strip()
        if not line:
            continue
        if line.startswith("Codes:"):
            legend=True
            continue
        if legend and " - " in line and "/" not in line:
            continue
        legend=False
        if platform=="ros7":
            if line.startswith(("Flags:", "Columns:", ";;;")):
                continue
            fields=dict(re.findall(r'([a-z-]+)=("[^"]*"|\S+)',line.replace('"','')))
            if dataset=="vrfs":
                rows.append(dict(vrf=context(fields["name"])))
            elif dataset=="addresses":
                item=ip_interface(fields["address"])
                rows.append(dict(ip=str(item.ip),prefix=str(item.network),interface=fields["interface"]))
            elif dataset=="neighbors":
                rows.append(dict(ip=address(fields["address"]),interface=fields["interface"],mac=fields.get("mac-address")))
            else:
                flags=line.split("dst-address=")[0]
                if fields["routing-table"]!=("main" if vrf==GLOBAL else vrf):
                    raise ValueError("wrong_table")
                hops=[]
                for gateway in fields.get("immediate-gw",fields.get("gateway","")).split(","):
                    ip,_,port=gateway.partition("%")
                    hops.append(dict(ip=ip,interface=port)) if "." in ip else hops.append(dict(interface=ip))
                proto=next((v for f,v in zip("bcso",("bgp","connected","static","ospf")) if f in flags),flags.strip())
                rows.append(route(fields["dst-address"],proto,hops,distance=int(fields["distance"])))
                rows[-1]["selected"]="A" in flags
            continue
        if dataset!="rib":
            parts=line.split()
            if line.startswith(("Interface ","IP Address ","Name ","VPN-Instance ","Protocol ","Total ","-","*","IP ADDRESS")):
                continue
            if dataset=="vrfs":
                rows.append(dict(vrf=context(parts[0]),rd=parts[1]))
            elif dataset=="addresses":
                if parts[1].lower()=="unassigned":
                    continue
                rows.append(dict(interface=parts[0],ip=address(parts[1].split("/")[0]),
                                 prefix=str(ip_interface(parts[1]).network) if "/" in parts[1] else None))
            elif dataset=="neighbors":
                cisco=parts[0]=="Internet"
                rows.append(dict(ip=address(parts[int(cisco)]),mac=parts[3 if cisco else 1],interface=parts[-1]))
            continue
        if line.startswith(("Codes:", "Gateway of last resort", "Routing Table:", "Route Flags:", "Destination/Mask","---","Public routing table","Destinations :", "Routes :")):
            continue
        if platform in ("ce","s"):
            parts=line.split()
            if "/" in parts[0]:
                prefix=parts.pop(0)
            elif not rows:
                raise ValueError("partial_cli")
            proto,pref,metric=parts[:3]
            ip,port=parts[-2:]
            rows.append(route(prefix,proto.lower(),[dict(ip=None if ip in ("0.0.0.0","::") or proto=="Direct" else ip,interface=port)],
                              distance=int(pref),metric=int(metric),fib=None))
        else:
            if " is subnetted" in line or " is variably subnetted" in line:
                continue
            match=re.fullmatch(r"([A-Z][A-Za-z0-9 *]*)\s+([\da-fA-F.:]+/\d+)\s*(.*)",line)
            if match:
                code,prefix,rest=match.groups()
                current=route(prefix,code.strip("* ").split()[0],[])
                rows.append(current)
            elif rows and line.startswith(("[","via ")):
                rest=line
            else:
                raise ValueError("unknown_format")
            weight=re.search(r"\[(\d+)/(\d+)\]",rest)
            if weight:
                current.update(distance=int(weight[1]),metric=int(weight[2]))
            if "is directly connected," in rest:
                current["hops"].append(dict(interface=rest.split(",")[-1].strip()))
            elif "via " in rest:
                parts=[x.strip() for x in rest.split("via ",1)[1].split(",")]
                port=parts[-1] if len(parts)>1 and re.match("[A-Za-z]",parts[-1]) else None
                current["hops"].append(dict(ip=address(parts[0]),interface=port))
            elif rest and not weight:
                raise ValueError("unknown_format")
    if dataset=="rib" and platform in ("ios","xe"):
        # Show ip route lists installed entries. Preserve all alternatives with identical priority only.
        by_prefix={}
        for row in rows:
            priority=(row.get("distance"),row.get("metric"),row["protocol"])
            if row.get("kind")=="local":
                continue
            first=by_prefix.setdefault(row["prefix"],priority)
            if first!=priority:
                raise ValueError("unknown_format")
    if not rows or any(not row.get("hops",[True]) for row in rows):
        raise ValueError("partial_cli")
    return rows


def ssh(profile,secret,host,dataset,vrf,target,check):
    import paramiko
    netconf=profile["platform"]=="netconf"
    if netconf:
        if vrf!=GLOBAL or target or dataset not in ("capabilities","interfaces","addresses","neighbors"):
            raise NotImplementedError
    else:
        cmd=command(profile["platform"],dataset,vrf,target)
    timeout=profile["timeout"]
    with paramiko.SSHClient() as client:
        client.load_system_host_keys()
        client.set_missing_host_key_policy(paramiko.RejectPolicy())
        auth={"password":secret}
        if profile["key"]:
            for key in (paramiko.Ed25519Key,paramiko.RSAKey,paramiko.ECDSAKey):
                try:
                    auth={"pkey":key.from_private_key(io.StringIO(secret))}
                    break
                except (paramiko.SSHException,ValueError):
                    continue
            else:
                raise ValueError("key_format")
        client.connect(str(ip_address(host)),port=profile["port"],username=profile["username"],
                       timeout=timeout,banner_timeout=timeout,auth_timeout=timeout,
                       allow_agent=False,look_for_keys=False,**auth)
        if netconf:
            from services.network_netconf import read
            return read(client,dataset,timeout,check)
        _,stdout,stderr=client.exec_command(cmd,timeout=timeout)
        stdout.channel.settimeout(min(0.5,timeout))
        end=monotonic()+timeout
        buf=bytearray()
        while True:
            check()
            if monotonic()>end:
                raise TimeoutError
            try:
                chunk=stdout.channel.recv(65536)
            except socket.timeout:
                continue
            if not chunk:
                break
            buf.extend(chunk)
            if len(buf)>32*1024*1024 or stdout.channel.recv_stderr_ready():
                raise ValueError("partial_cli")
        if stdout.channel.recv_exit_status() not in (0,-1) or stderr.read(1):
            raise ValueError("cli_error")
        return parse(profile["platform"],dataset,buf.decode(),vrf)


def parse_cef(output):
    """IPv4 CEF adjacency table. Reject unrecognized forwarding actions."""
    lines=iter(output.splitlines())
    if next(lines,"").split()!=["Prefix","Next","Hop","Interface"]:
        raise ValueError("unknown_format")
    rows=[]
    for line in lines:
        parts=line.split()
        if not parts:
            continue
        if "/" in parts[0]:
            prefix=parts.pop(0)
            if ip_network(prefix).version!=4:
                raise ValueError("unknown_format")
            current=route(prefix,"CEF",[],fib=True)
            rows.append(current)
        if not rows or len(parts) not in (1,2):
            raise ValueError("partial_cli")
        via=parts[0]
        port=parts[1] if len(parts)==2 else None
        action={"receive":"local","drop":"blackhole","attached":"connected","discard":"blackhole"}.get(via)
        if action:
            if current["hops"] or (via=="attached" and not port):
                raise ValueError("partial_cli")
            current["kind"]=action
            current["hops"].append(dict(interface=port))
        else:
            if current["kind"]!="CEF" or not port:
                raise ValueError("partial_cli")
            current["hops"].append(dict(ip=address(via),interface=port))
    if not rows:
        raise ValueError("partial_cli")
    return rows


def parse_ios_lookup(output):
    """Targeted IOS response. Keep the routing descriptor blocks together."""
    head=re.search(r"^Routing entry for ([^\s,]+)",output.strip())
    info=re.search(r'Known via "([\w .-]+)", distance (\d+), metric (\d+)',output)
    if not head or not info or "Routing Descriptor Blocks:" not in output:
        raise ValueError("partial_cli")
    blocks=output.split("Routing Descriptor Blocks:",1)[1]
    protocol=info[1].split()[0].lower()
    hops=[]
    for line in blocks.splitlines():
        line=line.strip("* ")
        if not line or line.startswith(("Route metric is ","AS Hops ","MPLS label:")):
            continue
        first,*rest=line.split(",")
        iface=next((part.strip()[4:] for part in rest if part.strip().startswith("via ")),None)
        if first=="directly connected" and iface:
            hops.append(dict(interface=iface))
        else:
            hops.append(dict(ip=address(first),interface=iface))
    if not hops:
        raise ValueError("partial_cli")
    return [route(head[1],protocol,hops,distance=int(info[2]),metric=int(info[3]))]
