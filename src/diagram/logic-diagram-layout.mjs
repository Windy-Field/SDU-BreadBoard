import { loadRuntimeScript } from "../ui/runtime-scripts.mjs";

// 布局库仅在首次生成图纸时载入，首屏无需解析整个ELK引擎
const LAYOUT_SCRIPT = "vendor/elk.bundled.js";
// 引脚、框内留白和连线的尺寸都以图纸像素为单位
const LOGIC_LAYOUT = {
    blockWidth: 155,
    pinCharacterWidth: 8,
    pinLabelGap: 28,
    top: 28,
    row: 23,
    pinPadding: 14,
    lead: 24,
    minimumBodyHeight: 42,
    bottom: 10,
    portSize: 4
};
// ELK 官方分层算法负责自动摆放、正交连线和反馈边，不参与逻辑计算
const LAYOUT_OPTIONS = {
    "elk.algorithm": "layered",
    "elk.direction": "RIGHT",
    "elk.edgeRouting": "ORTHOGONAL",
    "elk.separateConnectedComponents": "false",
    "elk.padding": "[top=38,left=38,bottom=38,right=38]",
    "elk.spacing.nodeNode": "48",
    "elk.layered.spacing.nodeNodeBetweenLayers": "100",
    "elk.layered.spacing.edgeNodeBetweenLayers": "32",
    "elk.spacing.edgeEdge": "16",
    "elk.layered.mergeEdges": "true",
    "elk.layered.feedbackEdges": "true",
    "elk.layered.nodePlacement.favorStraightEdges": "true",
    "elk.layered.unnecessaryBendpoints": "false",
    "elk.randomSeed": "1"
};
// 仅比较两种官方分层方式，沿用同一 ELK 算法，不另写寻路或改动引脚
const LAYERING_STRATEGIES = ["NETWORK_SIMPLEX", "LONGEST_PATH_SOURCE"];
// ELK 浮点坐标只在这个容差内视为重合，实际转角按方向变化计数
const COORDINATE_TOLERANCE = 0.000001;
let layoutEngine = null;
let loadingEngine = null;

// Node测试使用原依赖，离线网页和桌面页面使用同一份本地浏览器脚本
async function createLayoutEngine() {
    if (typeof window === "undefined") {
        const runtime = await import("elkjs/lib/elk.bundled.js");
        return new runtime.default();
    }
    await loadRuntimeScript(LAYOUT_SCRIPT);
    return new window.ELK();
}

// 初始化失败后释放任务，后续打开图纸可以重新尝试加载
function resetLayoutLoading(error) {
    loadingEngine = null;
    throw error;
}

// 固定引脚位置，输入在左，输出和双向引脚在右
function layoutPort(terminal, width, vertical, output) {
    let horizontal = -LOGIC_LAYOUT.portSize / 2;
    let side = "WEST";
    if (output) {
        horizontal = width - LOGIC_LAYOUT.portSize / 2;
        side = "EAST";
    }
    return {
        id: terminal.id,
        width: LOGIC_LAYOUT.portSize,
        height: LOGIC_LAYOUT.portSize,
        x: horizontal,
        y: vertical - LOGIC_LAYOUT.portSize / 2,
        terminal: terminal,
        layoutOptions: { "elk.port.side": side }
    };
}

// 返回引脚连线的外端，ELK 将线路接在端口外边而不是中心
export function leadEndX(port) {
    if (port.layoutOptions["elk.port.side"] === "EAST") {
        return port.x + port.width;
    }
    return port.x;
}

// 为一片芯片建立布局节点，未接引脚仍保留在框边
function blockNode(block) {
    const ports = [];
    let inputs = 0;
    let outputs = 0;
    let longestInput = 0;
    let longestOutput = 0;
    for (const terminal of block.terminals) {
        if (terminal.direction !== "input") {
            outputs = outputs + 1;
            longestOutput = Math.max(longestOutput, terminal.name.length);
        } else {
            inputs = inputs + 1;
            longestInput = Math.max(longestInput, terminal.name.length);
        }
    }
    const labelsWidth = (longestInput + longestOutput) * LOGIC_LAYOUT.pinCharacterWidth;
    const bodyWidth = labelsWidth + LOGIC_LAYOUT.pinLabelGap;
    const width = Math.max(LOGIC_LAYOUT.blockWidth, bodyWidth + LOGIC_LAYOUT.lead * 2);
    const rows = Math.max(inputs, outputs);
    const bodyHeight = Math.max(LOGIC_LAYOUT.minimumBodyHeight, (rows - 1) * LOGIC_LAYOUT.row + LOGIC_LAYOUT.pinPadding * 2);
    let inputIndex = 0;
    let outputIndex = 0;
    for (const terminal of block.terminals) {
        const output = terminal.direction !== "input";
        let index = inputIndex;
        let count = inputs;
        if (output) {
            index = outputIndex;
            count = outputs;
            outputIndex = outputIndex + 1;
        } else {
            inputIndex = inputIndex + 1;
        }
        let vertical = LOGIC_LAYOUT.top + bodyHeight / 2;
        if (count > 1) {
            vertical = LOGIC_LAYOUT.top + LOGIC_LAYOUT.pinPadding +
                index * LOGIC_LAYOUT.row;
        }
        ports.push(layoutPort(terminal, width, Math.round(vertical), output));
    }
    const height = LOGIC_LAYOUT.top + bodyHeight + LOGIC_LAYOUT.bottom;
    return {
        id: block.id,
        width: width,
        height: height,
        ports: ports,
        block: block,
        body: { x: LOGIC_LAYOUT.lead, y: LOGIC_LAYOUT.top, width: width - LOGIC_LAYOUT.lead * 2, height: bodyHeight },
        layoutOptions: { "elk.portConstraints": "FIXED_POS" }
    };
}

// 板载信号只在实际连入电路时显示，方向约束让按键在左、LED 在右
function boardNode(port) {
    const output = port.terminal.direction === "output";
    const width = 98;
    let layer = "LAST_SEPARATE";
    if (output) {
        layer = "FIRST_SEPARATE";
    }
    return {
        id: "board-" + port.id,
        width: width,
        height: 44,
        boardPort: port,
        ports: [layoutPort(port.terminal, width, 22, output)],
        layoutOptions: { "elk.portConstraints": "FIXED_POS", "elk.layered.layering.layerConstraint": layer }
    };
}

// 将一条网络接到全部显示端点，多驱动网络仍保留所有输出端，不能静默丢弃
function addNetworkEdges(graph, network, visible, statefulChips) {
    const members = [];
    const drivers = [];
    for (const terminal of network.members) {
        if (visible.has(terminal.id)) {
            members.push(terminal);
            if (terminal.direction === "output") {
                drivers.push(terminal);
            }
        }
    }
    if (members.length < 2) {
        return;
    }
    let source = members[0];
    if (drivers.length > 0) {
        source = drivers[0];
        for (const driver of drivers) {
            if (driver.pin === 0) {
                source = driver;
                break;
            }
        }
    }
    let sourceId = source.id;
    // 只接了指示灯的网络也需要画线，由一个分岔点连接位于右侧的各个端口
    if (source.pin === 0 && source.owner.startsWith("L")) {
        const junctionId = network.id + "-junction";
        graph.children.push({ id: junctionId, width: 0, height: 0, junctionNet: network.id, ports: [] });
        sourceId = junctionId;
    }
    // 边方向只服务于排版，不表示三态或 OC 网络的实际电流方向
    for (const terminal of members) {
        if (terminal.id === sourceId) {
            continue;
        }
        // 组合逻辑的连线优先向右，时序芯片返回的数据可以绕到前级
        let priority = "1";
        if (statefulChips.has(source.owner) || network.rail !== "") {
            priority = "0";
        }
        graph.edges.push({
            id: network.id + "-" + graph.edges.length,
            sources: [sourceId],
            targets: [terminal.id],
            netId: network.id,
            layoutOptions: { "elk.layered.priority.direction": priority }
        });
    }
}

// 创建 ELK 图结构，默认将电源网络改用同名标签，供电脚仍可在核对表查阅
export function createLogicGraph(diagram, showPower = false) {
    const byRoot = new Map();
    for (const network of diagram.nets) {
        byRoot.set(network.root, network);
    }
    const graph = { id: "logic", layoutOptions: LAYOUT_OPTIONS, children: [], edges: [] };
    const visible = new Set();
    const boardOwners = new Set();
    const statefulChips = new Set();
    for (const port of diagram.boardPorts) {
        boardOwners.add(port.id);
    }
    for (const block of diagram.blocks) {
        if (block.storesState) {
            statefulChips.add(block.id);
        }
        const node = blockNode(block);
        graph.children.push(node);
        for (const port of node.ports) {
            visible.add(port.id);
        }
    }
    for (const port of diagram.boardPorts) {
        const network = byRoot.get(port.terminal.root);
        const railPort = port.id === "VCC" || port.id === "GND";
        if (!network || (!showPower && railPort && network.rail !== "+5V / GND")) {
            continue;
        }
        const node = boardNode(port);
        graph.children.push(node);
        visible.add(port.terminal.id);
    }
    for (const network of diagram.nets) {
        for (const terminal of network.members) {
            if (terminal.pin === 0 && !visible.has(terminal.id) && !boardOwners.has(terminal.owner)) {
                const looseNode = boardNode({ id: terminal.owner, title: terminal.label, terminal: terminal });
                graph.children.push(looseNode);
                visible.add(terminal.id);
            }
        }
        if (showPower || network.rail === "" || network.rail === "+5V / GND") {
            addNetworkEdges(graph, network, visible, statefulChips);
        }
    }
    return graph;
}

// 统计真实转角和折线总长度，共线的中间点不增加拐角数
function logicDiagramMetrics(graph) {
    let bends = 0;
    let length = 0;
    for (const edge of graph.edges) {
        for (const section of edge.sections) {
            const points = [section.startPoint];
            for (const point of section.bendPoints || []) {
                points.push(point);
            }
            points.push(section.endPoint);
            let previous = "";
            for (let index = 1; index < points.length; index = index + 1) {
                const horizontal = Math.abs(points[index].x - points[index - 1].x);
                const vertical = Math.abs(points[index].y - points[index - 1].y);
                if (horizontal + vertical <= COORDINATE_TOLERANCE) {
                    continue;
                }
                let direction = "horizontal";
                if (horizontal <= COORDINATE_TOLERANCE) {
                    direction = "vertical";
                }
                if (previous !== "" && previous !== direction) {
                    bends = bends + 1;
                }
                previous = direction;
                length = length + horizontal + vertical;
            }
        }
    }
    return { bends: bends, length: length };
}

// 调用现成布局引擎，返回包含节点坐标、折线与交点的图纸数据
export async function layoutLogicDiagram(diagram, showPower = false) {
    if (!layoutEngine) {
        if (!loadingEngine) {
            loadingEngine = createLayoutEngine().catch(resetLayoutLoading);
        }
        layoutEngine = await loadingEngine;
    }
    let best = null;
    let bestMetrics = null;
    for (const strategy of LAYERING_STRATEGIES) {
        const graph = createLogicGraph(diagram, showPower);
        if (graph.children.length === 0) {
            return { id: graph.id, width: 400, height: 140, children: [], edges: [] };
        }
        graph.layoutOptions = Object.assign({}, LAYOUT_OPTIONS);
        graph.layoutOptions["elk.layered.layering.strategy"] = strategy;
        const candidate = await layoutEngine.layout(graph);
        const metrics = logicDiagramMetrics(candidate);
        const fewerBends = bestMetrics && metrics.bends < bestMetrics.bends;
        const shorter = bestMetrics && metrics.bends === bestMetrics.bends && metrics.length < bestMetrics.length;
        if (!best || fewerBends || shorter) {
            best = candidate;
            bestMetrics = metrics;
        }
    }
    return best;
}
