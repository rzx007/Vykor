# 技能

[skill-resource.ts](./skill-resource.ts) 提供 `client.skills`。已有管理连接可以读取官方技能市场、安装选定的版本及删除指定内容的技能。`client.runtime.listSkills` 读取 daemon 当前的已安装目录。

daemon 核对登记项目、工作目录、技能版本及文件内容，并保存安装结果。Desktop 负责筛选和展示，并让用户选择安装位置。新增技能管理调用放在本目录，测试放在 [__test__/](./__test__/skill-resource.test.ts)。
