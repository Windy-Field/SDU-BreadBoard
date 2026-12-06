import { BOARD, ROWS, emptyProject, placementError, validEndpoint, isPhysicalHole, portHole, positivePulseColumn, baseNode, pinHole, IO_LIMIT, validIoCount, NOTES_LIMIT, WIRING_VERSION } from "../board/board.mjs";
import { CHIP_MODELS } from "../chips/chips.mjs";
import { COMPLEMENT_NOTES } from "../experiments/presets.mjs";

// 单实验存储键，修改会影响旧数据恢复
export const STORAGE_KEY = "breadboard-lab-v1";
// 导入与编辑共同使用的规模限制
export const LIMITS = {
    chips: 40, // 单个实验的芯片数量上限
    wires: 800, // 单个实验的导线及上拉节点数量上限
    bends: 24, // 每根导线的转折点数量上限
    fileBytes: 2000000, // 单份电路文件的字节数上限
    nameLength: 80 // 实验名称字符数上限
};
// 兼容旧文件的坐标范围，不随可见画布高度变化
const FILE_BOUNDS = { width: 1300, height: 1280 };
// 旧补码文件需保留清零输入和溢出输出，不随新示例的默认显示变化
const LEGACY_COMPLEMENT_PORT_COUNT = 7;

// 判断转折点能否写入实验文件，编辑和导入都使用相同的坐标范围
export function validWireBend(bend) {
    if (!bend || !Number.isFinite(bend.x) || !Number.isFinite(bend.y)) {
        return false;
    }
    const fitsWidth = bend.x >= 0 && bend.x <= FILE_BOUNDS.width;
    const fitsHeight = bend.y >= 0 && bend.y <= FILE_BOUNDS.height;
    return fitsWidth && fitsHeight;
}

// 无版本旧文件的板载端口独立，版本 2 的第四块上下五孔也尚未桥接
function legacyNode(name, wiringVersion) {
    if (wiringVersion === undefined && (/^[KL]\d+$/.test(name) || name === "P+" || name === "P-")) {
        return name;
    }
    if (wiringVersion === undefined) {
        return baseNode(name, 2);
    }
    return baseNode(name, wiringVersion);
}

// 交换旧、新脉冲列的普通插孔，保留同列接线并给原有的第 55 列信号留出位置
function movePulseHole(name, wiringVersion) {
    if (!wiringVersion || wiringVersion === WIRING_VERSION) {
        return name;
    }
    const parts = name.split(":");
    if (parts[0] !== "B" + (BOARD.sections - 1) || !ROWS.includes(parts[1])) {
        return name;
    }
    const oldColumn = positivePulseColumn(wiringVersion);
    const newColumn = positivePulseColumn();
    const column = Number(parts[2]);
    if (column === oldColumn) {
        return parts[0] + ":" + parts[1] + ":" + newColumn;
    }
    if (column === newColumn) {
        return parts[0] + ":" + parts[1] + ":" + oldColumn;
    }
    return name;
}

// 在迁移核对中查找连通组，不修改原文件
function connectionRoot(parents, name) {
    if (!parents.has(name)) {
        parents.set(name, name);
    }
    let root = name;
    while (parents.get(root) !== root) {
        root = parents.get(root);
    }
    return root;
}

// 分别建立新旧连接组，用信号端口与芯片引脚检查是否出现额外短接
function verifyPortMigration(original, migrated) {
    const before = new Map();
    const after = new Map();
    for (const wire of original.wires) {
        const first = connectionRoot(before, legacyNode(wire.from, original.wiringVersion));
        const last = connectionRoot(before, legacyNode(wire.to, original.wiringVersion));
        before.set(last, first);
    }
    for (const wire of migrated.wires) {
        const first = connectionRoot(after, baseNode(wire.from));
        const last = connectionRoot(after, baseNode(wire.to));
        after.set(last, first);
    }
    const terminals = ["P+", "P-", "VCC", "GND"];
    for (let bit = 0; bit < IO_LIMIT; bit = bit + 1) {
        terminals.push("K" + bit, "L" + bit);
    }
    for (const chip of migrated.chips) {
        for (let pin = 1; pin <= CHIP_MODELS[chip.model].count; pin = pin + 1) {
            terminals.push(pinHole(chip, pin));
        }
    }
    const forward = new Map();
    const reverse = new Map();
    const endpoints = [];
    for (const name of terminals) {
        endpoints.push({ previous: name, current: name });
    }
    for (let index = 0; index < migrated.pullUps.length; index = index + 1) {
        endpoints.push({ previous: original.pullUps[index], current: migrated.pullUps[index] });
    }
    for (const endpoint of endpoints) {
        const oldGroup = connectionRoot(before, legacyNode(endpoint.previous, original.wiringVersion));
        const newGroup = connectionRoot(after, baseNode(endpoint.current));
        if ((forward.has(oldGroup) && forward.get(oldGroup) !== newGroup) || (reverse.has(newGroup) && reverse.get(newGroup) !== oldGroup)) {
            throw new Error("旧实验在 " + endpoint.previous + " 对应列已有其他信号，迁移会改变连接，请先备份并调整该列接线");
        }
        forward.set(oldGroup, newGroup);
        reverse.set(newGroup, oldGroup);
    }
}

// 旧文件中的板载端点改接同列空孔，已占用的真实孔优先保留
function migrateEndpoint(name, occupied) {
    if (isPhysicalHole(name)) {
        return name;
    }
    const preferred = portHole(name);
    if (preferred === "") {
        throw new Error("无法找到端口对应的面包板孔：" + name);
    }
    const parts = preferred.split(":");
    if (preferred.startsWith("R:")) {
        for (let index = Number(parts[2]); index >= 0; index = index - 1) {
            const hole = parts[0] + ":" + parts[1] + ":" + index;
            if (!occupied.has(hole)) {
                occupied.add(hole);
                return hole;
            }
        }
    } else {
        let rows = "JIHGF";
        if (parts[1] === "A") {
            rows = "ABCDE";
        }
        for (const row of rows) {
            const hole = parts[0] + ":" + row + ":" + parts[2];
            if (!occupied.has(hole)) {
                occupied.add(hole);
                return hole;
            }
        }
    }
    throw new Error(name + " 对应列已无空孔，原文件未修改，请先腾出一个插孔");
}

// 先核对文件结构和规模，后续字段校验只处理格式明确的实验对象
function validateProjectHeader(value) {
    if (!value || value.version !== 1 || !Array.isArray(value.chips) || !Array.isArray(value.wires) || !Array.isArray(value.switches)) {
        throw new Error("文件不是受支持的电路格式");
    }
    if (value.wiringVersion !== undefined && ![2, 3, WIRING_VERSION].includes(value.wiringVersion)) {
        throw new Error("不支持这份文件的接线布局版本");
    }
    if (value.chips.length > LIMITS.chips || value.wires.length > LIMITS.wires || value.switches.length !== IO_LIMIT) {
        throw new Error("电路规模超过限制，或按键数量不正确");
    }
}

// 恢复名称、备注、显示位数和电源设置，兼容旧版补码模式字段
function restoreProjectSettings(value, project) {
    // 旧文件的显示位数继续保留，补码示例的控制端和溢出端也一并显示
    if (value.inputCount !== undefined || value.outputCount !== undefined) {
        if (!validIoCount(value.inputCount) || !validIoCount(value.outputCount)) {
            throw new Error("输入和输出显示位数必须为 1～" + IO_LIMIT);
        }
        project.inputCount = value.inputCount;
        project.outputCount = value.outputCount;
    }
    if (value.mode === "complement") {
        project.inputCount = Math.max(project.inputCount, LEGACY_COMPLEMENT_PORT_COUNT);
        project.outputCount = Math.max(project.outputCount, LEGACY_COMPLEMENT_PORT_COUNT);
    }
    if (value.notes === undefined && value.mode === "complement") {
        project.notes = COMPLEMENT_NOTES;
    } else if (value.notes !== undefined) {
        if (typeof value.notes !== "string" || value.notes.length > NOTES_LIMIT) {
            throw new Error("备注必须是文字，且不能超过 " + NOTES_LIMIT + " 个字符");
        }
        project.notes = value.notes;
    }
    if (typeof value.name === "string") {
        project.name = value.name.slice(0, LIMITS.nameLength);
    }
    project.power = value.power === true;
}

// 核对上拉节点的数量与端点，重复节点不写入恢复结果
function restorePullUps(value, project) {
    if (value.pullUps !== undefined) {
        if (!Array.isArray(value.pullUps) || value.pullUps.length > LIMITS.wires) {
            throw new Error("上拉节点列表格式不正确");
        }
        const seen = new Set();
        for (const endpoint of value.pullUps) {
            if (!validEndpoint(endpoint) || seen.has(endpoint)) {
                throw new Error("上拉节点不合法或重复");
            }
            project.pullUps.push(movePulseHole(endpoint, value.wiringVersion));
            seen.add(endpoint);
        }
    }
}

// 按合法物理位置恢复芯片，返回被引脚占用的孔供导线校验使用
function restoreChips(value, project) {
    const identifiers = new Set();
    const occupied = new Set();
    for (const entry of value.chips) {
        if (!entry || typeof entry.id !== "string" || !/^U[1-9][0-9]*$/.test(entry.id) || identifiers.has(entry.id)) {
            throw new Error("芯片编号不合法或重复");
        }
        const chip = { id: entry.id, model: entry.model, section: entry.section, column: entry.column };
        const error = placementError(project.chips, chip, "");
        if (error !== "") {
            throw new Error(error);
        }
        identifiers.add(chip.id);
        project.chips.push(chip);
        for (let pin = 1; pin <= CHIP_MODELS[chip.model].count; pin = pin + 1) {
            occupied.add(pinHole(chip, pin));
        }
    }
    return occupied;
}

// 校验并迁移导线，保留真实端点占用检查和旧端口迁移顺序
function restoreWires(value, project, occupied) {
    const identifiers = new Set();
    // 迁移时不能抢占文件中已有的物理端点
    const reserved = new Set(occupied);
    for (const entry of value.wires) {
        if (entry && isPhysicalHole(entry.from)) {
            reserved.add(movePulseHole(entry.from, value.wiringVersion));
        }
        if (entry && isPhysicalHole(entry.to)) {
            reserved.add(movePulseHole(entry.to, value.wiringVersion));
        }
    }
    for (const entry of value.wires) {
        if (!entry || typeof entry.id !== "string" || !/^W[1-9][0-9]*$/.test(entry.id) || identifiers.has(entry.id)) {
            throw new Error("导线编号不合法或重复");
        }
        if (!validEndpoint(entry.from) || !validEndpoint(entry.to) || entry.from === entry.to) {
            throw new Error("导线端点不合法，或同一个孔被重复占用");
        }
        if (typeof entry.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(entry.color) || !Array.isArray(entry.bends) || entry.bends.length > LIMITS.bends) {
            throw new Error("导线颜色或转折点不合法");
        }
        const bends = [];
        for (const bend of entry.bends) {
            if (!validWireBend(bend)) {
                throw new Error("导线转折点超出面包板范围");
            }
            bends.push({ x: bend.x, y: bend.y });
        }
        const firstHole = movePulseHole(entry.from, value.wiringVersion);
        const lastHole = movePulseHole(entry.to, value.wiringVersion);
        const from = migrateEndpoint(firstHole, reserved);
        const to = migrateEndpoint(lastHole, reserved);
        if (from === to || occupied.has(from) || occupied.has(to)) {
            throw new Error("导线或芯片占用了同一个孔，请检查端点");
        }
        if (from !== entry.from || to !== entry.to) {
            bends.length = 0;
        }
        const wire = { id: entry.id, from: from, to: to, color: entry.color, bends: bends };
        if (entry.angle !== undefined && entry.angle !== 45) {
            throw new Error("导线角度设置不正确");
        }
        if (entry.angle === 45) {
            wire.angle = 45;
        }
        project.wires.push(wire);
        occupied.add(from);
        occupied.add(to);
        identifiers.add(entry.id);
    }
}

// 每个输入只接受已知的零或一，不从其他类型隐式转换
function restoreSwitches(value, project) {
    for (let index = 0; index < IO_LIMIT; index = index + 1) {
        if (value.switches[index] !== 0 && value.switches[index] !== 1) {
            throw new Error("按键状态必须是 0 或 1");
        }
        project.switches[index] = value.switches[index];
    }
}

// 校验并重建导入电路，各字段分开恢复，只返回完成全部校验的工程
export function validateProject(value) {
    validateProjectHeader(value);
    const project = emptyProject();
    restoreProjectSettings(value, project);
    restorePullUps(value, project);
    const occupied = restoreChips(value, project);
    restoreWires(value, project, occupied);
    restoreSwitches(value, project);
    if (value.wiringVersion !== WIRING_VERSION) {
        verifyPortMigration(value, project);
    }
    return project;
}
