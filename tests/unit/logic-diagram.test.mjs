import test from "node:test";
import assert from "node:assert/strict";
import { buildLogicDiagram, updateDiagramLevels } from "../../src/diagram/logic-diagram.mjs";
import { complementPreset } from "../../src/experiments/presets.mjs";
import { createRuntime, simulate } from "../../src/simulation/engine.mjs";
import { emptyProject, baseNode, pinHole } from "../../src/board/board.mjs";
import { CHIP_MODELS } from "../../src/chips/chips.mjs";
import { createLogicGraph, layoutLogicDiagram, leadEndX } from "../../src/diagram/logic-diagram-layout.mjs";
import { ramPreset } from "../../src/experiments/ram-preset.mjs";
import { timingPreset } from "../../src/experiments/timing-preset.mjs";

// 按端点显示文字查找逻辑网络，返回该网络的端点名称
function networkLabelsFor(diagram, firstLabel) {
    for (const network of diagram.nets) {
        let found = false;
        for (const member of network.members) {
            if (member.label === firstLabel) {
                found = true;
            }
        }
        if (found) {
            const labels = [];
            for (const member of network.members) {
                labels.push(member.label);
            }
            return labels;
        }
    }
    return [];
}

// 核对三个实验的芯片框数量及图纸两侧的输入和输出
async function testDiagramDirection() {
    for (const project of [complementPreset(), ramPreset(), timingPreset()]) {
        const diagram = buildLogicDiagram(project, simulate(project, createRuntime()));
        const graph = await layoutLogicDiagram(diagram);
        const chips = new Map();
        for (const item of graph.children) {
            if (item.body) {
                chips.set(item.id, item);
            }
        }
        assert.deepEqual(Array.from(chips.keys()).sort(), project.chips.map(chipIdentifier).sort());
        assert.ok(chips.get("U4").x < chips.get("U2").x || project.chips.length !== 5);
        for (const item of graph.children) {
            if (!item.boardPort) {
                continue;
            }
            for (const chip of chips.values()) {
                if (item.boardPort.terminal.direction === "output") {
                    assert.ok(item.x + item.width <= chip.x, item.id);
                } else {
                    assert.ok(item.x >= chip.x + chip.width, item.id);
                }
            }
        }
    }
}

// 返回存档中的芯片编号，供图纸元件一一比对
function chipIdentifier(chip) {
    return chip.id;
}

// 使用默认实物接线生成图纸数据，核对输入、加法器和寄存器确实在同一网络
function testComplementConnections() {
    const project = complementPreset();
    const result = simulate(project, createRuntime());
    const diagram = buildLogicDiagram(project, result);
    const inputNetwork = networkLabelsFor(diagram, "K0 按键");
    const processedNetwork = networkLabelsFor(diagram, "U4 · 3脚 1Y");
    const sumNetwork = networkLabelsFor(diagram, "U2 · 4脚 Σ1");
    assert.ok(inputNetwork.includes("U4 · 1脚 1A"));
    assert.ok(processedNetwork.includes("U2 · 6脚 B1"));
    assert.ok(sumNetwork.includes("U1 · 3脚 D0"));
    assert.ok(diagram.nets.length > 0);
    assert.equal(diagram.floatingInputs.length, 0);
    assert.equal(inputNetwork.includes("U2 · 6脚 B1"), false);
}

// 逻辑图生成前后，工程、仿真状态和引脚电平表都不应变化
function testReadOnlyDiagram() {
    const project = complementPreset();
    const runtime = createRuntime();
    const result = simulate(project, runtime);
    const before = JSON.stringify({ project: project, runtime: runtime, result: result });
    buildLogicDiagram(project, result);
    assert.equal(JSON.stringify({ project: project, runtime: runtime, result: result }), before);
}

// 每条布局边的两端必须属于同一真实网络，反馈线、分支和脚位不能串接
async function testPhysicalNetworks() {
    const project = complementPreset();
    const result = simulate(project, createRuntime());
    const diagram = buildLogicDiagram(project, result);
    for (const showPower of [false, true]) {
        const graph = await layoutLogicDiagram(diagram, showPower);
        const portNets = new Map();
        const positions = new Map();
        let chipCount = 0;
        for (const item of graph.children) {
            assert.ok(Number.isFinite(item.x) && Number.isFinite(item.y));
            if (item.body) {
                chipCount = chipCount + 1;
            }
            for (const port of item.ports) {
                portNets.set(port.id, port.terminal.netId);
                const vertical = port.y + port.height / 2;
                positions.set(port.id, { x: item.x + leadEndX(port), y: item.y + vertical });
                if (item.body) {
                    assert.ok(vertical >= item.body.y && vertical <= item.body.y + item.body.height);
                }
            }
        }
        assert.equal(chipCount, project.chips.length);
        for (const edge of graph.edges) {
            assert.equal(portNets.get(edge.sources[0]), edge.netId);
            assert.equal(portNets.get(edge.targets[0]), edge.netId);
            assert.ok(edge.sections.length > 0);
            const section = edge.sections[0];
            assert.deepEqual(section.startPoint, positions.get(edge.sources[0]));
            assert.deepEqual(section.endPoint, positions.get(edge.targets[0]));
            for (const section of edge.sections) {
                const points = [section.startPoint];
                for (const point of section.bendPoints || []) {
                    points.push(point);
                }
                points.push(section.endPoint);
                for (let index = 1; index < points.length; index = index + 1) {
                    const first = points[index - 1];
                    const last = points[index];
                    assert.ok(first.x === last.x || first.y === last.y);
                }
            }
        }
        assert.ok(graph.edges.length > 30);
        assert.ok(graph.width > 0 && graph.height > 0);
    }
}

// 输入直连输出、空白电路和仅有导线的网络都应保留
function testDirectAndLooseWires() {
    const project = emptyProject();
    let diagram = buildLogicDiagram(project, simulate(project, createRuntime()));
    assert.equal(createLogicGraph(diagram).children.length, 0);
    project.wires.push({ id: "W1", from: "B3:A:49", to: "B0:D:49", color: "#1976d2", bends: [] });
    diagram = buildLogicDiagram(project, simulate(project, createRuntime()));
    assert.ok(networkLabelsFor(diagram, "K0 按键").includes("L0 LED"));
    assert.equal(createLogicGraph(diagram).edges.length, 1);
    project.wires.push({ id: "W2", from: "B1:A:1", to: "B1:A:3", color: "#1976d2", bends: [] });
    project.wires.push({ id: "W3", from: "B1:B:3", to: "B1:A:5", color: "#1976d2", bends: [] });
    diagram = buildLogicDiagram(project, simulate(project, createRuntime()));
    assert.equal(createLogicGraph(diagram).edges.length, 4);
    assert.notEqual(baseNode("B1:A:1"), baseNode("B1:F:1"));
}

// 每种型号都只画一个框，引脚名与芯片模型一致，供电脚也在这个框内
function testEveryChipPins() {
    for (const name of Object.keys(CHIP_MODELS)) {
        const project = emptyProject();
        const chip = { id: "U1", model: name, section: 1, column: 10 };
        project.chips.push(chip);
        const diagram = buildLogicDiagram(project, simulate(project, createRuntime()));
        const graph = createLogicGraph(diagram);
        assert.equal(graph.children.length, 1, name);
        assert.equal(graph.children[0].id, chip.id);
        const model = CHIP_MODELS[name];
        const pins = new Set();
        for (const block of graph.children) {
            for (const port of block.ports) {
                assert.ok(!pins.has(port.terminal.pin), name);
                pins.add(port.terminal.pin);
                assert.equal(port.terminal.name, model.labels[port.terminal.pin]);
                assert.equal(port.terminal.endpoint, pinHole(chip, port.terminal.pin));
            }
        }
        for (const pin of model.inputs.concat(model.outputs, [model.power, model.ground])) {
            assert.ok(pins.has(pin), name + " 缺少物理脚 " + pin);
        }
    }
}

// 同一网络存在两个推挽输出时保留两个驱动，不替用户修正错误接线
function testConflictingOutputs() {
    const project = emptyProject();
    const chip = { id: "U1", model: "74LS08", section: 1, column: 10 };
    project.chips.push(chip);
    const first = pinHole(chip, 3).replace(":F:", ":G:");
    const second = pinHole(chip, 6).replace(":F:", ":G:");
    project.wires.push({ id: "W1", from: first, to: second, color: "#1976d2", bends: [] });
    const diagram = buildLogicDiagram(project, simulate(project, createRuntime()));
    const graph = createLogicGraph(diagram);
    const network = networkLabelsFor(diagram, "U1 · 3脚 1Y");
    assert.ok(network.includes("U1 · 6脚 2Y"));
    assert.equal(graph.edges.length, 1);
}

// 无驱动的灯口也可彼此连线，布局不能把灯口当作右侧的驱动端
async function testConnectedLamps() {
    const project = emptyProject();
    project.wires.push({ id: "W1", from: "B0:A:49", to: "B0:A:47", color: "#1976d2", bends: [] });
    const diagram = buildLogicDiagram(project, simulate(project, createRuntime()));
    const graph = await layoutLogicDiagram(diagram);
    assert.equal(graph.edges.length, 2);
    assert.equal(graph.edges[0].sources[0], graph.edges[1].sources[0]);
    assert.notEqual(graph.edges[0].targets[0], graph.edges[1].targets[0]);
}

// 改变电平后只刷新已有网络，图纸节点和端点继续使用原对象
function testDiagramLevels() {
    const project = complementPreset();
    const runtime = createRuntime();
    const diagram = buildLogicDiagram(project, simulate(project, runtime));
    const terminal = diagram.terminals.get("K0-pin-0");
    assert.equal(terminal.level, 0);
    project.switches[0] = 1;
    updateDiagramLevels(diagram, simulate(project, runtime));
    assert.equal(diagram.terminals.get(terminal.id), terminal);
    assert.equal(terminal.level, 1);
}

test("逻辑连接图按真实连通关系显示补码电路端点", testComplementConnections);
test("逻辑图不会改变电路或仿真状态", testReadOnlyDiagram);
test("自动布局保留真实网络且所有线段正交", testPhysicalNetworks);
test("空白实验、板内直连和裸导线正确显示", testDirectAndLooseWires);
test("全部芯片的逻辑图脚位完整", testEveryChipPins);
test("多驱动网络保留所有真实输出", testConflictingOutputs);
test("各实验按芯片分框并将输入、输出排在两侧", testDiagramDirection);
test("只有指示灯的网络也能连线", testConnectedLamps);
test("仿真更新只刷新图纸电平", testDiagramLevels);
