export const accents=['#2563eb','#0d9488','#9333ea','#ea580c','#db2777','#0891b2','#4f46e5','#65a30d','#be123c','#b45309'];

export const pathStyles=[
    {selector:'.pa-dim',style:{opacity:0.44}},
    {selector:'.pa-route',style:{
        'underlay-opacity':0.44,'underlay-padding':5,
        'underlay-color':el=>el.scratch('_paColor') || accents[0]
    }},
    {selector:'edge.pa-route',style:{'arrow-scale':1.4,'transition-duration':'0s'}},
    {selector:'edge.pa-forward',style:{'mid-target-arrow-shape':'triangle',
        'mid-target-arrow-color':el=>el.scratch('_paColor')}},
    {selector:'edge.pa-back',style:{'mid-source-arrow-shape':'triangle',
        'mid-source-arrow-color':el=>el.scratch('_paColor')}},
    {selector:'.pa-common',style:{'underlay-color':'#eab308','underlay-padding':8}},
    {selector:'edge.pa-trouble',style:{'underlay-color':'#dc2626','underlay-opacity':0.66}},
    {selector:'edge.pa-limit',style:{'line-style':'dashed','underlay-padding':9}},
    {selector:'node.pa-start',style:{'outline-color':'#0d9488','outline-width':5,'outline-offset':3}},
    {selector:'node.pa-end',style:{'outline-color':'#db2777','outline-width':5,'outline-offset':3,'outline-style':'dashed'}},
    {selector:'.pa-focus',style:{'overlay-color':'#f59e0b','overlay-padding':10,'overlay-opacity':0.55}}
];
