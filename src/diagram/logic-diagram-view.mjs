import { element, node, refreshIcons, svgElement, SVG_NAMESPACE } from "../ui/dom.mjs";
import { copyStyledSvg, createExportPalette, encodeSvgImage } from "../ui/image-export.mjs";
import { bindFileExport } from "../ui/export-dialog.mjs";
import { refreshSelect } from "../ui/select-control.mjs";
import { buildLogicDiagram, updateDiagramLevels } from "./logic-diagram.mjs";
import { layoutLogicDiagram, leadEndX } from "./logic-diagram-layout.mjs";
import { bindViewportPan } from "../ui/viewport-pan.mjs";
import { bindViewportSelection } from "../ui/viewport-selection.mjs";
import { pathIntersectsRectangle, segmentIntersectsRectangle } from "../ui/selection-geometry.mjs";
import { wheelZoomFactor } from "../ui/motion.mjs";

// 图纸的缩放上下限、步长以及适应宽度时预留的空白
const VIEW_OPTIONS = { minimum: 0.15, maximum: 2.5, step: 0.15, margin: 24 };
// 逻辑图允许左键和中键平移，布局状态与键盘焦点由图纸界面维护
const DIAGRAM_PAN_OPTIONS = {
    buttons: [0, 1],
    activeClass: "logic-panning",
    canStart: canPanDiagram,
    onStart: prepareDiagramPan
};
// 逻辑图按真实网络框选，任意支线命中后整组网络一起高亮
const DIAGRAM_SELECTION_OPTIONS = { canStart: canSelectDiagramArea, onSelect: selectDiagramArea };
// 布局期间暂停图纸操作，关闭按钮始终可用
const DIAGRAM_CONTROLS = ["logic-export", "logic-show-power", "logic-fit", "logic-zoom-in", "logic-zoom-out", "logic-network"];
// 引脚名称、供电标签和分岔点的位置以图纸像素为单位
const SYMBOL_DRAW = { junctionRadius: 4.5, labelOffset: 9, railOffset: 4 };
let currentDiagram = null;
let currentGraph = null;
let currentProject = null;
let currentResult = null;
let renderedResult = null;
let zoom = 1;
let generation = 0;
let diagramPan = null;
let diagramSelection = null;
const selectedNetworks = new Set();

// 找到端点所属网络，电源标签和线路点击都使用同一份完整网络
function terminalNetwork(terminal) {
    for (const network of currentDiagram.nets) {
        if (network.root === terminal.root) {
            return network;
        }
    }
    return null;
}

// 将网络编号与当前电平写入图形，键盘聚焦后也能查看端点列表
function makeNetworkTarget(shape, network) {
    shape.dataset.net = network.id;
    shape.setAttribute("tabindex", "0");
    shape.setAttribute("role", "button");
    shape.setAttribute("aria-pressed", "false");
    setNetworkLevel(shape, network);
}

// 更新可见线型和读屏提示，不改变节点位置或当前选择
function setNetworkLevel(shape, network) {
    shape.dataset.level = String(network.level);
    shape.setAttribute("aria-label", network.id + "，电平 " + network.level);
}

// 绘制正交路径，交叉不带连接点，不同网络仍可分别选中
function drawEdge(svg, edge) {
    const network = currentDiagram.nets.find(findEdgeNetwork.bind(null, edge.netId));
    for (const section of edge.sections || []) {
        let path = "M " + section.startPoint.x + " " + section.startPoint.y;
        for (const point of section.bendPoints || []) {
            path = path + " L " + point.x + " " + point.y;
        }
        path = path + " L " + section.endPoint.x + " " + section.endPoint.y;
        const group = svgElement(svg, "g", { class: "logic-edge" });
        makeNetworkTarget(group, network);
        svgElement(group, "path", { d: path, class: "logic-wire-halo" });
        svgElement(group, "path", { d: path, class: "logic-wire" });
        svgElement(group, "path", { d: path, class: "logic-wire-hit" });
        svgElement(group, "title", {}, network.id + " · " + network.members.length + " 个端点");
    }
}

// 全部线路画完后再标分岔点，只采纳 ELK 提供的同一网络连接点
function drawJunctions(svg) {
    const drawn = new Set();
    const layer = svgElement(svg, "g", { class: "logic-junction-layer" });
    for (const edge of currentGraph.edges) {
        for (const point of edge.junctionPoints || []) {
            drawJunction(layer, drawn, edge.netId, point);
        }
    }
    for (const item of currentGraph.children) {
        if (item.junctionNet) {
            drawJunction(layer, drawn, item.junctionNet, item);
        }
    }
}

// 同一网络在同一个坐标只画一个分岔点
function drawJunction(layer, drawn, networkId, point) {
    const key = networkId + ":" + point.x + ":" + point.y;
    if (drawn.has(key)) {
        return;
    }
    drawn.add(key);
    svgElement(layer, "circle", {
        cx: point.x, cy: point.y, r: SYMBOL_DRAW.junctionRadius,
        class: "logic-junction", "data-net": networkId
    });
}

// Array.find 的命名回调只比较网络编号，不修改模型
function findEdgeNetwork(id, network) {
    return network.id === id;
}

// 电源线收起时，在框外的短线上标出该端点实际连接的电源
function drawRailLabel(group, network, horizontal, vertical, anchor) {
    if (!network || network.rail === "" || network.rail === "+5V / GND" || element("logic-show-power").checked) {
        return;
    }
    svgElement(group, "text", {
        x: horizontal, y: vertical - SYMBOL_DRAW.railOffset,
        "text-anchor": anchor, class: "logic-power-label"
    }, network.rail);
}

// 框内只显示引脚名称，框外短线保留点击和键盘核对功能
function drawPort(group, port, item) {
    const terminal = port.terminal;
    const right = terminal.direction !== "input";
    const endX = leadEndX(port);
    const centerY = port.y + port.height / 2;
    const body = item.body;
    let boundary = body.x;
    let textX = boundary + SYMBOL_DRAW.labelOffset;
    let anchor = "start";
    let railAnchor = "end";
    if (right) {
        boundary = body.x + body.width;
        textX = boundary - SYMBOL_DRAW.labelOffset;
        anchor = "end";
        railAnchor = "start";
    }
    const network = terminalNetwork(terminal);
    const target = svgElement(group, "g", { class: "logic-pin", "data-terminal": terminal.id });
    if (network) {
        makeNetworkTarget(target, network);
    }
    svgElement(target, "line", { x1: endX, y1: centerY, x2: boundary, y2: centerY, class: "logic-pin-lead" });
    svgElement(target, "text", { x: textX, y: centerY + 4, "text-anchor": anchor, class: "logic-pin-label" }, terminal.name);
    drawRailLabel(target, network, boundary, centerY, railAnchor);
    svgElement(target, "title", {}, pinDescription(terminal));
}

// 鼠标提示保留物理脚号和仿真电平，图纸上只显示引脚名称
function pinDescription(terminal) {
    return terminal.label + " · " + terminal.level;
}

// 绘制板载端口，输入与输出沿图纸两侧排列
function drawBoardNode(group, item) {
    const port = item.boardPort;
    const terminal = item.ports[0];
    const network = terminalNetwork(port.terminal);
    let labelX = 0;
    let wireEnd = item.width - 24;
    let railAnchor = "end";
    if (port.terminal.direction !== "output") {
        labelX = 20;
        wireEnd = 16;
        railAnchor = "start";
    }
    svgElement(group, "text", { x: labelX, y: 18, class: "logic-component-title" }, port.title);
    svgElement(group, "text", { x: labelX, y: 34, class: "logic-level-text" }, String(port.terminal.level));
    const endX = leadEndX(terminal);
    const centerY = terminal.y + terminal.height / 2;
    svgElement(group, "line", { x1: endX, y1: centerY, x2: wireEnd, y2: centerY, class: "logic-pin-lead" });
    drawRailLabel(group, network, endX, centerY, railAnchor);
    if (network) {
        makeNetworkTarget(group, network);
    }
    group.dataset.terminal = port.terminal.id;
}

// 每片芯片只画一个框，编号和型号放在框外
function drawNode(svg, item) {
    const group = svgElement(svg, "g", { transform: "translate(" + item.x + " " + item.y + ")", class: "logic-component" });
    group.dataset.component = item.id;
    if (item.boardPort) {
        drawBoardNode(group, item);
        return;
    }
    const block = item.block;
    const body = item.body;
    svgElement(group, "rect", {
        x: body.x, y: body.y, width: body.width, height: body.height, class: "logic-component-body"
    });
    svgElement(group, "text", {
        x: item.width / 2, y: 16, "text-anchor": "middle", class: "logic-component-title"
    }, block.title);
    for (const port of item.ports) {
        drawPort(group, port, item);
    }
    svgElement(group, "title", {}, block.title);
}

// 把布局结果转换为图纸，图形和网络核对信息均来自同一份快照
function drawGraph() {
    selectedNetworks.clear();
    const svg = element("logic-diagram");
    svg.replaceChildren();
    svg.setAttribute("viewBox", "0 0 " + currentGraph.width + " " + currentGraph.height);
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "当前电路逻辑连线图");
    svgElement(svg, "rect", { width: currentGraph.width, height: currentGraph.height, class: "logic-paper" });
    for (const edge of currentGraph.edges) {
        drawEdge(svg, edge);
    }
    drawJunctions(svg);
    for (const item of currentGraph.children) {
        if (!item.junctionNet) {
            drawNode(svg, item);
        }
    }
    if (currentGraph.children.length === 0) {
        svgElement(svg, "text", { x: 24, y: 60, class: "logic-component-title" }, "当前实验没有芯片或连线");
    }
    const select = element("logic-network");
    const placeholder = node("option", "网络核对", "");
    placeholder.value = "";
    select.replaceChildren(placeholder);
    for (const network of currentDiagram.nets) {
        const option = node("option", network.id + " · " + network.members[0].label, "");
        option.value = network.id;
        select.append(option);
    }
    element("logic-network-members").replaceChildren();
    fitLogicDiagram();
}

// 重新生成图纸时保留工程与仿真的原对象，仅读取当前网络数据
async function generateDiagram() {
    diagramPan.finish();
    diagramSelection.cancel();
    const request = generation + 1;
    generation = request;
    element("logic-diagram-dialog").setAttribute("aria-busy", "true");
    element("logic-diagram-summary").textContent = "正在生成逻辑图";
    element("logic-export-error").hidden = true;
    // 清空旧图，避免这次布局失败时显示上一份电路的网络与引脚
    currentGraph = null;
    const svg = element("logic-diagram");
    svg.replaceChildren();
    svg.removeAttribute("style");
    element("logic-network-members").replaceChildren();
    const networkPicker = element("logic-network");
    const placeholder = node("option", "网络核对", "");
    placeholder.value = "";
    networkPicker.replaceChildren(placeholder);
    element("logic-zoom-label").textContent = "";
    for (const id of DIAGRAM_CONTROLS) {
        element(id).disabled = true;
    }
    refreshSelect(networkPicker);
    try {
        const diagram = buildLogicDiagram(currentProject, currentResult);
        const graph = await layoutLogicDiagram(diagram, element("logic-show-power").checked);
        if (generation !== request || !element("logic-diagram-dialog").open) {
            return;
        }
        currentDiagram = diagram;
        currentGraph = graph;
        updateDiagramLevels(diagram, currentResult);
        renderedResult = currentResult;
        drawGraph();
        refreshVisibleLevels();
        element("logic-diagram-summary").textContent = currentProject.chips.length + " 片芯片 · " +
            diagram.nets.length + " 组网络";
        for (const id of DIAGRAM_CONTROLS) {
            element(id).disabled = false;
        }
        refreshSelect(networkPicker);
    } catch (error) {
        if (generation !== request || !element("logic-diagram-dialog").open) {
            return;
        }
        element("logic-diagram-summary").textContent = "逻辑图生成失败：" + error.message;
        element("logic-show-power").disabled = false;
    } finally {
        if (generation === request) {
            element("logic-diagram-dialog").setAttribute("aria-busy", "false");
        }
    }
}

// 打开只读逻辑图，所有图纸操作均不改变原接线、输入或寄存器
export function openLogicDiagram(project, result) {
    currentProject = project;
    currentResult = result;
    element("logic-diagram-dialog").showModal();
    generateDiagram();
}

// 窗口打开时同步最新仿真，只有接线变化才重新排布图纸
export function refreshLogicDiagram(project, result) {
    if (!element("logic-diagram-dialog").open) {
        return;
    }
    const previous = currentResult;
    currentProject = project;
    currentResult = result;
    if (!previous || previous.signature !== result.signature) {
        generateDiagram();
        return;
    }
    if (!currentGraph || renderedResult === result) {
        return;
    }
    updateDiagramLevels(currentDiagram, result);
    renderedResult = result;
    refreshVisibleLevels();
}

// 同步线路、板载端口、引脚提示和当前选中的网络列表
function refreshVisibleLevels() {
    const networks = new Map();
    for (const network of currentDiagram.nets) {
        networks.set(network.id, network);
    }
    const svg = element("logic-diagram");
    const targets = svg.querySelectorAll('[data-net][role="button"]');
    for (const target of targets) {
        const network = networks.get(target.dataset.net);
        setNetworkLevel(target, network);
        const text = target.querySelector(".logic-level-text");
        if (text) {
            text.textContent = String(network.level);
        }
    }
    for (const pin of svg.querySelectorAll(".logic-pin")) {
        const terminal = currentDiagram.terminals.get(pin.dataset.terminal);
        pin.querySelector("title").textContent = pinDescription(terminal);
    }
    if (selectedNetworks.size > 0) {
        renderNetworkMembers();
    }
}

// 关闭窗口后作废尚未返回的布局结果
function closeLogicDiagram() {
    generation = generation + 1;
    element("logic-diagram-dialog").close();
}

// 按指定比例显示图纸，默认保持画布中心不动，也可传入鼠标位置作为缩放中心
function setLogicZoom(value, anchor = null) {
    if (!currentGraph) {
        return;
    }
    const viewport = element("logic-diagram-scroll");
    const svg = element("logic-diagram");
    const bounds = viewport.getBoundingClientRect();
    let offsetX = viewport.clientWidth / 2;
    let offsetY = viewport.clientHeight / 2;
    if (anchor) {
        offsetX = anchor.clientX - bounds.left - viewport.clientLeft;
        offsetY = anchor.clientY - bounds.top - viewport.clientTop;
    }
    const diagramX = (viewport.scrollLeft + offsetX) / zoom;
    const diagramY = (viewport.scrollTop + offsetY) / zoom;
    zoom = Math.max(VIEW_OPTIONS.minimum, Math.min(VIEW_OPTIONS.maximum, value));
    svg.style.width = currentGraph.width * zoom + "px";
    svg.style.height = currentGraph.height * zoom + "px";
    element("logic-zoom-label").textContent = Math.round(zoom * 100) + "%";
    // 补偿尺寸变化引起的偏移，让缩放前后观察的是同一个电路位置
    viewport.scrollLeft = diagramX * zoom - offsetX;
    viewport.scrollTop = diagramY * zoom - offsetY;
}

// 默认按可用宽度适应图纸，保留最低缩放以免文字完全不可辨认
function fitLogicDiagram() {
    if (currentGraph) {
        const width = element("logic-diagram-scroll").clientWidth - VIEW_OPTIONS.margin;
        setLogicZoom(width / currentGraph.width);
        element("logic-diagram-scroll").scrollLeft = 0;
        element("logic-diagram-scroll").scrollTop = 0;
    }
}

// 放大逻辑图，线段和文字一起缩放
function zoomInLogicDiagram() {
    setLogicZoom(zoom + VIEW_OPTIONS.step);
}

// 缩小逻辑图，不影响面包板原有缩放
function zoomOutLogicDiagram() {
    setLogicZoom(zoom - VIEW_OPTIONS.step);
}

// Ctrl 或 Command 加滚轮缩放，普通滚轮仍交给浏览器滚动图纸
function wheelLogicDiagram(event) {
    if (!event.ctrlKey && !event.metaKey) {
        return;
    }
    event.preventDefault();
    if (!currentGraph || element("logic-diagram-dialog").getAttribute("aria-busy") === "true") {
        return;
    }
    const viewport = element("logic-diagram-scroll");
    const scale = wheelZoomFactor(event, viewport);
    setLogicZoom(zoom * scale, event);
}

// 有图纸且布局完成后允许平移，生成期间保持原图纸位置
function canPanDiagram(event) {
    if (event.ctrlKey || event.metaKey || diagramSelection.isSelecting()) {
        return false;
    }
    return canSelectDiagramArea();
}

// 图纸生成完成且没有左键平移时允许框选，业务仍只读取当前图纸
function canSelectDiagramArea() {
    if (!currentGraph || element("logic-diagram-dialog").getAttribute("aria-busy") === "true") {
        return false;
    }
    return !diagramPan.isDragging();
}

// 平移后将键盘焦点留在图纸容器，方向键可继续滚动查看
function prepareDiagramPan() {
    element("logic-diagram-scroll").focus({ preventScroll: true });
}

// 根据网络集合同步高亮、按钮状态和端点表，多选时菜单显示已选数量
function renderNetworkSelection() {
    const select = element("logic-network");
    const placeholder = select.options[0];
    placeholder.textContent = "网络核对";
    select.value = "";
    if (selectedNetworks.size === 1) {
        for (const id of selectedNetworks) {
            select.value = id;
        }
    } else if (selectedNetworks.size > 1) {
        placeholder.textContent = "已选 " + selectedNetworks.size + " 组网络";
    }
    refreshSelect(select);
    for (const shape of element("logic-diagram").querySelectorAll("[data-net]")) {
        const selected = selectedNetworks.has(shape.dataset.net);
        shape.classList.toggle("logic-active-net", selected);
        if (shape.getAttribute("role") === "button") {
            shape.setAttribute("aria-pressed", String(selected));
        }
    }
    renderNetworkMembers();
}

// 显示选中网络的当前电平及全部端点，保留菜单和画布焦点
function renderNetworkMembers() {
    const members = element("logic-network-members");
    members.replaceChildren();
    for (const network of currentDiagram.nets) {
        if (!selectedNetworks.has(network.id)) {
            continue;
        }
        members.append(node("strong", network.id + " · 电平 " + network.level, ""));
        for (const terminal of network.members) {
            members.append(node("span", terminal.label, ""));
        }
        for (const endpoint of network.pullUps) {
            members.append(node("span", "弱上拉 · " + endpoint, ""));
        }
    }
}

// 菜单选择替换原网络集合，空字符串统一用于清除选择
function selectNetwork(id) {
    selectedNetworks.clear();
    if (id !== "") {
        selectedNetworks.add(id);
    }
    renderNetworkSelection();
}

// 点击已选网络只取消这一组，Ctrl 点击新网络追加，普通点击新网络替换选择
function clickDiagram(event) {
    const target = event.target.closest("[data-net]");
    if (!target) {
        selectNetwork("");
        return;
    }
    const id = target.dataset.net;
    if (selectedNetworks.has(id)) {
        selectedNetworks.delete(id);
        renderNetworkSelection();
    } else if (event.ctrlKey || event.metaKey) {
        selectedNetworks.add(id);
        renderNetworkSelection();
    } else {
        selectNetwork(id);
    }
}

// 将屏幕选框转为图纸坐标，缩放和滚动只影响换算，不影响实际网络
function selectDiagramArea(rectangle, multiple) {
    const bounds = element("logic-diagram").getBoundingClientRect();
    const area = {
        left: (rectangle.left - bounds.left) / zoom,
        top: (rectangle.top - bounds.top) / zoom,
        right: (rectangle.right - bounds.left) / zoom,
        bottom: (rectangle.bottom - bounds.top) / zoom
    };
    if (!multiple) {
        selectedNetworks.clear();
    }
    for (const edge of currentGraph.edges) {
        for (const section of edge.sections || []) {
            const points = [section.startPoint];
            for (const point of section.bendPoints || []) {
                points.push(point);
            }
            points.push(section.endPoint);
            if (pathIntersectsRectangle(points, area)) {
                selectedNetworks.add(edge.netId);
            }
        }
    }
    // 外置引脚短线也属于网络，单独框住引脚时无需碰到长导线
    const leads = element("logic-diagram").querySelectorAll("[data-net] .logic-pin-lead");
    for (const lead of leads) {
        const transform = lead.getScreenCTM();
        const first = new DOMPoint(lead.x1.baseVal.value, lead.y1.baseVal.value).matrixTransform(transform);
        const last = new DOMPoint(lead.x2.baseVal.value, lead.y2.baseVal.value).matrixTransform(transform);
        if (segmentIntersectsRectangle(first, last, rectangle)) {
            selectedNetworks.add(lead.closest("[data-net]").dataset.net);
        }
    }
    renderNetworkSelection();
}

// 回车和空格提供与鼠标点线相同的网络核对操作
function keyDiagram(event) {
    if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        clickDiagram(event);
    }
}

// 选择网络菜单后与图纸中的线路高亮保持一致
function changeNetwork(event) {
    selectNetwork(event.currentTarget.value);
}

// 按原始图纸尺寸生成 SVG 或 PNG，缩放和滚动不影响输出
function createLogicImage(format) {
    if (!currentGraph) {
        throw new Error("逻辑图尚未生成");
    }
    const source = element("logic-diagram");
    const palette = createExportPalette();
    const copy = copyStyledSvg(source, palette);
    copy.setAttribute("xmlns", SVG_NAMESPACE);
    copy.setAttribute("width", String(currentGraph.width));
    copy.setAttribute("height", String(currentGraph.height));
    return encodeSvgImage(copy, format);
}

// 将逻辑图控件绑定一次，窗口反复打开时不重复添加监听
export function bindLogicDiagram() {
    const viewport = element("logic-diagram-scroll");
    diagramPan = bindViewportPan(viewport, DIAGRAM_PAN_OPTIONS);
    diagramSelection = bindViewportSelection(viewport, DIAGRAM_SELECTION_OPTIONS);
    viewport.addEventListener("wheel", wheelLogicDiagram, { passive: false });
    element("logic-diagram-dialog").addEventListener("close", diagramPan.finish);
    element("logic-diagram-dialog").addEventListener("close", diagramSelection.cancel);
    element("close-logic-diagram").addEventListener("click", closeLogicDiagram);
    element("logic-show-power").addEventListener("change", generateDiagram);
    element("logic-fit").addEventListener("click", fitLogicDiagram);
    element("logic-zoom-in").addEventListener("click", zoomInLogicDiagram);
    element("logic-zoom-out").addEventListener("click", zoomOutLogicDiagram);
    bindFileExport("logic-export", "logic", createLogicImage);
    element("logic-network").addEventListener("change", changeNetwork);
    viewport.addEventListener("click", clickDiagram);
    element("logic-diagram").addEventListener("keydown", keyDiagram);
    refreshIcons();
}
