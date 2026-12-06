// 本机网页入口和共享存档文件名，公开发布包只携带运行文件
export const SHARED_WORKSPACE = {
    host: "127.0.0.1",
    port: 49183,
    route: "/local-workspace",
    filename: "shared-workspace.json",
    snapshotFile: "personal-workspace.json",
    tokenFile: "shared-web-key.txt",
    pairingPrefix: "#workspace=",
    maxBytes: 4 * 1024 * 1024,
    refreshInterval: 1500,
    timeout: 4000
};

// 备份含缩进和换行，可以比共享服务写入的紧凑 JSON 更大
export const WORKSPACE_BACKUP_MAX_BYTES = 16 * 1024 * 1024;

export const SHARED_WEB_ORIGIN = "http://" + SHARED_WORKSPACE.host + ":" + SHARED_WORKSPACE.port;
