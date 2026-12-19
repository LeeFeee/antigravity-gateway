'use strict';
// 测试专用桩：Windows 宿主缺少 SeSecurityPrivilege 时，上游凭据 ACL 硬化
// （Set-Acl 二次保护已保护文件）必然失败，属于宿主环境限制而非路由逻辑缺陷。
// 集成测试使用无凭据假账号验证路由行为，与凭证私有权限无关，因此在测试
// 子进程里跳过 ACL 硬化。仅通过 node --require 在测试子进程加载；
// 生产容器为 Linux（POSIX chmod 路径），不经过本文件。
const mod = require('../../src/account-storage-permissions.js');
mod.AccountStoragePermissions.prototype.protect = function protectStub() {};
