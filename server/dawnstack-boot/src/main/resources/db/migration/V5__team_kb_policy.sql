-- 团队知识库编辑权限策略：ALL（所有成员可新建/编辑）/ ADMIN_CREATOR（仅管理员可新建；创建者与管理员可编辑/恢复）
ALTER TABLE qs_team ADD COLUMN kb_edit_policy VARCHAR(16) NOT NULL DEFAULT 'ALL';
