# 技能页面服务

`skill-service.ts` 使用 `client.runtime.listSkills` 读取已安装技能，并经 `client.skills` 读取官方市场、安装和删除。安装使用用户选定的个人或项目范围。删除只提交一次，失败时由页面重新读取列表并展示原始错误。

daemon 持有技能文件和项目记录，用运行端的数据根筛除当前隐藏工作区。桌面采用返回的范围，断开时只对读取执行重连。 [技能资源](../../../../../../packages/client/src/resources/skills/README.md)

新增页面服务逻辑放在这里，新测试放在同级 `__test__/`。`skill-service.test.ts` 覆盖后台错误、连接重试和删除。
