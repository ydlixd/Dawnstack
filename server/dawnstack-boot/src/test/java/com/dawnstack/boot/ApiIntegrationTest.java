package com.dawnstack.boot;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest
@AutoConfigureMockMvc
@TestPropertySource(properties = {
        "spring.datasource.url=jdbc:h2:mem:dawnstack_test;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1;DEFAULT_NULL_ORDERING=HIGH",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "dawnstack.storage.local-dir=./target/test-uploads"
})
class ApiIntegrationTest {

    @Autowired
    MockMvc mvc;

    @Autowired
    ObjectMapper om;

    private static int seq = 0;

    private String uniq(String prefix) {
        return prefix + System.nanoTime() % 1000000 + (++seq);
    }

    private JsonNode json(MvcResult r) throws Exception {
        return om.readTree(r.getResponse().getContentAsString(StandardCharsets.UTF_8));
    }

    private record Account(long id, String username, String accessToken, String refreshToken) {
    }

    private Account register(String username, String password, String displayName) throws Exception {
        String body = om.writeValueAsString(Map.of("username", username, "password", password, "displayName", displayName));
        MvcResult r = mvc.perform(post("/api/v1/auth/register").contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().isOk()).andReturn();
        JsonNode data = json(r).path("data");
        return new Account(data.path("user").path("id").asLong(), username,
                data.path("accessToken").asText(), data.path("refreshToken").asText());
    }

    private String bearer(Account a) {
        return "Bearer " + a.accessToken();
    }

    private long createTeam(Account owner, String name) throws Exception {
        MvcResult r = mvc.perform(post("/api/v1/teams").header("Authorization", bearer(owner))
                        .contentType(MediaType.APPLICATION_JSON).content(om.writeValueAsString(Map.of("name", name))))
                .andExpect(status().isOk()).andReturn();
        return json(r).path("data").path("id").asLong();
    }

    // ---------------- 认证 ----------------

    @Test
    void auth_flow_register_login_me_refresh_logout() throws Exception {
        String uname = uniq("alice");
        Account a = register(uname, "secret123", "爱丽丝");
        assertThat(a.accessToken()).isNotBlank();
        assertThat(a.refreshToken()).isNotBlank();

        // /me 需要令牌
        mvc.perform(get("/api/v1/auth/me")).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/v1/auth/me").header("Authorization", bearer(a)))
                .andExpect(status().isOk());

        // 错误密码
        mvc.perform(post("/api/v1/auth/login").contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("username", uname, "password", "wrong"))))
                .andExpect(status().isUnauthorized());

        // 正常登录
        MvcResult login = mvc.perform(post("/api/v1/auth/login").contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("username", uname, "password", "secret123"))))
                .andExpect(status().isOk()).andReturn();
        JsonNode data = json(login).path("data");
        String refresh = data.path("refreshToken").asText();
        assertThat(data.path("user").path("displayName").asText()).isEqualTo("爱丽丝");

        // 刷新令牌轮换：旧刷新令牌只能使用一次
        MvcResult refreshed = mvc.perform(post("/api/v1/auth/refresh").contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("refreshToken", refresh))))
                .andExpect(status().isOk()).andReturn();
        String newRefresh = json(refreshed).path("data").path("refreshToken").asText();
        assertThat(newRefresh).isNotEqualTo(refresh);
        mvc.perform(post("/api/v1/auth/refresh").contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("refreshToken", refresh))))
                .andExpect(status().isUnauthorized());

        // 注销后刷新令牌失效
        String newAccess = json(refreshed).path("data").path("accessToken").asText();
        mvc.perform(post("/api/v1/auth/logout").header("Authorization", "Bearer " + newAccess)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("refreshToken", newRefresh))))
                .andExpect(status().isOk());
        mvc.perform(post("/api/v1/auth/refresh").contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("refreshToken", newRefresh))))
                .andExpect(status().isUnauthorized());

        // 重名注册冲突
        mvc.perform(post("/api/v1/auth/register").contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("username", uname, "password", "secret123"))))
                .andExpect(status().isConflict());
    }

    @Test
    void openapi_docs_available() throws Exception {
        MvcResult r = mvc.perform(get("/v3/api-docs")).andExpect(status().isOk()).andReturn();
        String body = r.getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(body).contains("/api/v1/auth/login");
        assertThat(body).contains("/api/v1/sync/push");
        assertThat(body).contains("Dawnstack");
    }

    @Test
    void protected_endpoints_require_token() throws Exception {
        mvc.perform(get("/api/v1/teams")).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/v1/sync/pull?since=0")).andExpect(status().isUnauthorized());
        mvc.perform(get("/actuator/health")).andExpect(status().isOk());
    }

    @Test
    void cors_allows_explicit_local_dev_origin_but_rejects_unlisted_origin() throws Exception {
        mvc.perform(get("/actuator/health").header("Origin", "https://untrusted.example"))
                .andExpect(status().isForbidden());
        mvc.perform(get("/actuator/health").header("Origin", "http://localhost:5173"))
                .andExpect(status().isOk())
                .andExpect(header().string("Access-Control-Allow-Origin", "http://localhost:5173"));
    }

    // ---------------- 团队、共享与分享 ----------------

    @Test
    void team_share_comment_and_public_link_flow() throws Exception {
        Account a = register(uniq("owner"), "secret123", "团队所有者");
        Account b = register(uniq("member"), "secret123", "成员乙");
        Account c = register(uniq("outsider"), "secret123", "外部用户");

        long teamId = createTeam(a, "研发一队");
        // 添加成员：仅管理员可操作
        mvc.perform(post("/api/v1/teams/" + teamId + "/members").header("Authorization", bearer(b))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("username", c.username(), "role", "MEMBER"))))
                .andExpect(status().isForbidden());
        mvc.perform(post("/api/v1/teams/" + teamId + "/members").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("username", b.username(), "role", "MEMBER"))))
                .andExpect(status().isOk());

        // 成员列表
        MvcResult members = mvc.perform(get("/api/v1/teams/" + teamId + "/members").header("Authorization", bearer(a)))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(members).path("data")).hasSize(2);

        // 共享会话到团队
        Map<String, Object> shareReq = Map.of(
                "sessionId", "sess-1",
                "title", "日报汇总",
                "agentKey", "deveco",
                "snapshot", Map.of("messages", List.of(Map.of("role", "user", "content", "今天做了什么")))
        );
        MvcResult shared = mvc.perform(post("/api/v1/teams/" + teamId + "/sessions").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON).content(om.writeValueAsString(shareReq)))
                .andExpect(status().isOk()).andReturn();
        long sharedId = json(shared).path("data").path("id").asLong();

        // 非成员不可访问
        mvc.perform(get("/api/v1/teams/" + teamId + "/sessions").header("Authorization", bearer(c)))
                .andExpect(status().isForbidden());

        // 成员可见
        MvcResult list = mvc.perform(get("/api/v1/teams/" + teamId + "/sessions").header("Authorization", bearer(b)))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(list).path("data")).hasSize(1);
        assertThat(json(list).path("data").get(0).path("title").asText()).isEqualTo("日报汇总");

        // 创建带密码的只读分享链接
        MvcResult linkRes = mvc.perform(post("/api/v1/shares").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("sharedSessionId", sharedId, "password", "1234"))))
                .andExpect(status().isOk()).andReturn();
        JsonNode link = json(linkRes).path("data");
        long linkId = link.path("id").asLong();
        String token = link.path("token").asText();

        // 公开解析：无密码/错误密码 401，正确密码 200
        mvc.perform(get("/api/v1/shares/" + token)).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/v1/shares/" + token + "?password=bad")).andExpect(status().isUnauthorized());
        MvcResult resolved = mvc.perform(get("/api/v1/shares/" + token + "?password=1234"))
                .andExpect(status().isOk()).andReturn();
        JsonNode content = json(resolved).path("data");
        assertThat(content.path("title").asText()).isEqualTo("日报汇总");
        assertThat(content.path("snapshot").path("messages").get(0).path("content").asText()).isEqualTo("今天做了什么");

        // 撤销后不可访问
        mvc.perform(delete("/api/v1/shares/" + linkId).header("Authorization", bearer(a))).andExpect(status().isOk());
        mvc.perform(get("/api/v1/shares/" + token + "?password=1234")).andExpect(status().isNotFound());

        // 无密码分享链接
        MvcResult link2Res = mvc.perform(post("/api/v1/shares").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("sharedSessionId", sharedId))))
                .andExpect(status().isOk()).andReturn();
        String token2 = json(link2Res).path("data").path("token").asText();
        mvc.perform(get("/api/v1/shares/" + token2)).andExpect(status().isOk());

        // 成员评论与查询
        MvcResult comment = mvc.perform(post("/api/v1/sessions/" + sharedId + "/comments").header("Authorization", bearer(b))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("messageId", "m1", "content", "这个总结很清楚"))))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(comment).path("data").path("authorName").asText()).isEqualTo("成员乙");
        MvcResult comments = mvc.perform(get("/api/v1/sessions/" + sharedId + "/comments").header("Authorization", bearer(a)))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(comments).path("data")).hasSize(1);
        mvc.perform(post("/api/v1/sessions/" + sharedId + "/comments").header("Authorization", bearer(c))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("content", "未授权评论"))))
                .andExpect(status().isForbidden());

        // 邀请码加入：C 通过邀请码成为成员后可见共享会话
        MvcResult inviteRes = mvc.perform(post("/api/v1/teams/" + teamId + "/invites?ttlHours=24").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON).content("{\"role\":\"MEMBER\"}"))
                .andExpect(status().isOk()).andReturn();
        String code = json(inviteRes).path("data").path("code").asText();
        mvc.perform(post("/api/v1/invites/" + code + "/accept").header("Authorization", bearer(c)))
                .andExpect(status().isOk());
        mvc.perform(get("/api/v1/teams/" + teamId + "/sessions").header("Authorization", bearer(c)))
                .andExpect(status().isOk());
        // 邀请码不可重复使用
        Account d = register(uniq("late"), "secret123", "迟到用户");
        mvc.perform(post("/api/v1/invites/" + code + "/accept").header("Authorization", bearer(d)))
                .andExpect(status().isConflict());
    }

    @Test
    void share_link_expired_and_member_removal() throws Exception {
        Account a = register(uniq("owner2"), "secret123", "所有者");
        Account b = register(uniq("member2"), "secret123", "成员");
        long teamId = createTeam(a, "二队");
        mvc.perform(post("/api/v1/teams/" + teamId + "/members").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("username", b.username()))))
                .andExpect(status().isOk());

        Map<String, Object> req = Map.of("sessionId", "s2", "title", "过期测试", "agentKey", "opencode",
                "snapshot", Map.of("messages", List.of()));
        MvcResult shared = mvc.perform(post("/api/v1/teams/" + teamId + "/sessions").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON).content(om.writeValueAsString(req)))
                .andExpect(status().isOk()).andReturn();
        long sharedId = json(shared).path("data").path("id").asLong();

        Map<String, Object> linkReq = Map.of("sharedSessionId", sharedId, "expiresAt", "2020-01-01T00:00:00Z");
        MvcResult link = mvc.perform(post("/api/v1/shares").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON).content(om.writeValueAsString(linkReq)))
                .andExpect(status().isOk()).andReturn();
        String token = json(link).path("data").path("token").asText();
        mvc.perform(get("/api/v1/shares/" + token)).andExpect(status().isBadRequest());

        // 所有者不能被移除；普通成员移除自己后失去访问权限
        mvc.perform(delete("/api/v1/teams/" + teamId + "/members/" + a.id()).header("Authorization", bearer(a)))
                .andExpect(status().isForbidden());
        mvc.perform(delete("/api/v1/teams/" + teamId + "/members/" + b.id()).header("Authorization", bearer(b)))
                .andExpect(status().isOk());
        mvc.perform(get("/api/v1/teams/" + teamId + "/sessions").header("Authorization", bearer(b)))
                .andExpect(status().isForbidden());
    }

    @Test
    void audit_log_records_actions_and_requires_admin() throws Exception {
        Account a = register(uniq("auditowner"), "secret123", "审计所有者");
        Account b = register(uniq("auditmember"), "secret123", "审计成员");
        Account c = register(uniq("auditout"), "secret123", "外部用户");
        long teamId = createTeam(a, "审计团队");
        mvc.perform(post("/api/v1/teams/" + teamId + "/members").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("username", b.username(), "role", "MEMBER"))))
                .andExpect(status().isOk());

        Map<String, Object> shareReq = Map.of("sessionId", "audit-s1", "title", "审计共享", "agentKey", "deveco",
                "snapshot", Map.of("messages", List.of()));
        MvcResult shared = mvc.perform(post("/api/v1/teams/" + teamId + "/sessions").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON).content(om.writeValueAsString(shareReq)))
                .andExpect(status().isOk()).andReturn();
        long sharedId = json(shared).path("data").path("id").asLong();
        MvcResult link = mvc.perform(post("/api/v1/shares").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("sharedSessionId", sharedId, "password", "1234"))))
                .andExpect(status().isOk()).andReturn();
        String token = json(link).path("data").path("token").asText();
        mvc.perform(get("/api/v1/shares/" + token + "?password=bad")).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/v1/shares/" + token + "?password=1234")).andExpect(status().isOk());
        mvc.perform(post("/api/v1/sessions/" + sharedId + "/comments").header("Authorization", bearer(b))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("content", "审计评论"))))
                .andExpect(status().isOk());

        // 普通成员与外部用户无权查询审计日志
        mvc.perform(get("/api/v1/teams/" + teamId + "/audit").header("Authorization", bearer(b)))
                .andExpect(status().isForbidden());
        mvc.perform(get("/api/v1/teams/" + teamId + "/audit").header("Authorization", bearer(c)))
                .andExpect(status().isForbidden());

        // 所有者可查询到关键操作
        MvcResult audit = mvc.perform(get("/api/v1/teams/" + teamId + "/audit?limit=50").header("Authorization", bearer(a)))
                .andExpect(status().isOk()).andReturn();
        JsonNode rows = json(audit).path("data");
        assertThat(rows.size()).isGreaterThanOrEqualTo(6);
        java.util.Set<String> actions = new java.util.HashSet<>();
        for (JsonNode n : rows) actions.add(n.path("action").asText());
        assertThat(actions).contains("TEAM_CREATE", "MEMBER_ADD", "SESSION_SHARE", "SHARE_CREATE", "SHARE_ACCESS", "COMMENT_ADD");
        boolean hasFailedAccess = false;
        boolean hasSuccessAccess = false;
        for (JsonNode n : rows) {
            if ("SHARE_ACCESS".equals(n.path("action").asText())) {
                String d = n.path("detail").asText();
                if (d.contains("密码错误")) hasFailedAccess = true;
                if (d.contains("访问成功")) hasSuccessAccess = true;
                assertThat(n.path("ip").asText()).isNotBlank();
            }
        }
        assertThat(hasFailedAccess).isTrue();
        assertThat(hasSuccessAccess).isTrue();

        // 按 action 过滤
        MvcResult filtered = mvc.perform(get("/api/v1/teams/" + teamId + "/audit?action=SHARE_ACCESS").header("Authorization", bearer(a)))
                .andExpect(status().isOk()).andReturn();
        JsonNode filteredRows = json(filtered).path("data");
        assertThat(filteredRows.size()).isGreaterThanOrEqualTo(1);
        for (JsonNode n : filteredRows) {
            assertThat(n.path("action").asText()).isEqualTo("SHARE_ACCESS");
        }
    }

    @Test
    void team_kb_share_search_update_and_permissions() throws Exception {
        Account a = register(uniq("kbowner"), "secret123", "知识所有者");
        Account b = register(uniq("kbmember"), "secret123", "知识成员");
        Account c = register(uniq("kbout"), "secret123", "外部用户");
        long teamId = createTeam(a, "知识团队");
        mvc.perform(post("/api/v1/teams/" + teamId + "/members").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("username", b.username(), "role", "MEMBER"))))
                .andExpect(status().isOk());

        // 非成员不可访问团队知识库
        mvc.perform(get("/api/v1/teams/" + teamId + "/kb").header("Authorization", bearer(c)))
                .andExpect(status().isForbidden());

        // 所有者共享文档（带标签）
        Map<String, Object> req = Map.of("title", "缓存规范", "content", "本地缓存需要设置 TTL 与容量上限，并记录命中率。",
                "tags", List.of("规范", "缓存"));
        MvcResult saved = mvc.perform(post("/api/v1/teams/" + teamId + "/kb").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON).content(om.writeValueAsString(req)))
                .andExpect(status().isOk()).andReturn();
        JsonNode doc = json(saved).path("data");
        long docId = doc.path("id").asLong();
        assertThat(doc.path("title").asText()).isEqualTo("缓存规范");
        assertThat(doc.path("tags").toString()).contains("缓存");
        assertThat(doc.path("createdByName").asText()).isEqualTo("知识所有者");

        // 成员可列出并按标签检索
        MvcResult list = mvc.perform(get("/api/v1/teams/" + teamId + "/kb").header("Authorization", bearer(b)))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(list).path("data")).hasSize(1);
        MvcResult search = mvc.perform(get("/api/v1/teams/" + teamId + "/kb/search").param("q", "缓存")
                        .header("Authorization", bearer(b)))
                .andExpect(status().isOk()).andReturn();
        JsonNode results = json(search).path("data");
        assertThat(results.size()).isGreaterThanOrEqualTo(1);
        assertThat(results.get(0).path("title").asText()).isEqualTo("缓存规范");
        assertThat(results.get(0).path("snippet").asText()).contains("缓存");

        // 成员更新文档
        Map<String, Object> upd = Map.of("id", docId, "title", "缓存规范 V2", "content", "更新内容：Redis 缓存 TTL 规范。", "tags", List.of("缓存"), "note", "补充容量上限说明");
        MvcResult updated = mvc.perform(post("/api/v1/teams/" + teamId + "/kb").header("Authorization", bearer(b))
                        .contentType(MediaType.APPLICATION_JSON).content(om.writeValueAsString(upd)))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(updated).path("data").path("title").asText()).isEqualTo("缓存规范 V2");

        // 版本历史：创建 + 更新共 2 个版本；可查看详情并恢复至首版
        MvcResult vers = mvc.perform(get("/api/v1/teams/" + teamId + "/kb/" + docId + "/versions").header("Authorization", bearer(b)))
                .andExpect(status().isOk()).andReturn();
        JsonNode versionRows = json(vers).path("data");
        assertThat(versionRows.size()).isEqualTo(2);
        assertThat(versionRows.get(0).path("note").asText()).isEqualTo("补充容量上限说明");
        assertThat(versionRows.get(1).path("note").asText()).isEqualTo("创建文档");
        long firstVersionId = versionRows.get(1).path("id").asLong();
        MvcResult vdetail = mvc.perform(get("/api/v1/teams/" + teamId + "/kb/" + docId + "/versions/" + firstVersionId)
                        .header("Authorization", bearer(a)))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(vdetail).path("data").path("title").asText()).isEqualTo("缓存规范");
        assertThat(json(vdetail).path("data").path("content").asText()).contains("TTL");
        MvcResult restored = mvc.perform(post("/api/v1/teams/" + teamId + "/kb/" + docId + "/versions/" + firstVersionId + "/restore")
                        .header("Authorization", bearer(a)))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(restored).path("data").path("title").asText()).isEqualTo("缓存规范");
        assertThat(json(restored).path("data").path("content").asText()).contains("TTL 与容量上限");
        MvcResult versAfter = mvc.perform(get("/api/v1/teams/" + teamId + "/kb/" + docId + "/versions").header("Authorization", bearer(a)))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(versAfter).path("data").size()).isEqualTo(3);
        assertThat(json(versAfter).path("data").get(0).path("note").asText()).contains("恢复自版本");
        // 非成员不可查看版本
        mvc.perform(get("/api/v1/teams/" + teamId + "/kb/" + docId + "/versions").header("Authorization", bearer(c)))
                .andExpect(status().isForbidden());

        // 非创建者成员不可删除他人文档；所有者可删除
        mvc.perform(delete("/api/v1/teams/" + teamId + "/kb/" + docId).header("Authorization", bearer(b)))
                .andExpect(status().isForbidden());
        mvc.perform(delete("/api/v1/teams/" + teamId + "/kb/" + docId).header("Authorization", bearer(a)))
                .andExpect(status().isOk());
        MvcResult after = mvc.perform(get("/api/v1/teams/" + teamId + "/kb").header("Authorization", bearer(a)))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(after).path("data")).isEmpty();

        // 审计日志记录了知识库操作
        MvcResult audit = mvc.perform(get("/api/v1/teams/" + teamId + "/audit?action=KB_SHARE").header("Authorization", bearer(a)))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(audit).path("data").size()).isGreaterThanOrEqualTo(1);
    }

    @Test
    void team_kb_edit_policy_restricts_non_admin_members() throws Exception {
        Account owner = register(uniq("polowner"), "secret123", "策略所有者");
        Account member = register(uniq("polmember"), "secret123", "策略成员");
        long teamId = createTeam(owner, "策略团队");
        mvc.perform(post("/api/v1/teams/" + teamId + "/members").header("Authorization", bearer(owner))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("username", member.username(), "role", "MEMBER"))))
                .andExpect(status().isOk());

        // 默认 ALL：成员可新建与编辑
        Map<String, Object> docReq = Map.of("title", "成员文档", "content", "成员创建的文档内容", "tags", List.of("测试"));
        MvcResult created = mvc.perform(post("/api/v1/teams/" + teamId + "/kb").header("Authorization", bearer(member))
                        .contentType(MediaType.APPLICATION_JSON).content(om.writeValueAsString(docReq)))
                .andExpect(status().isOk()).andReturn();
        long memberDocId = json(created).path("data").path("id").asLong();
        MvcResult ownerDoc = mvc.perform(post("/api/v1/teams/" + teamId + "/kb").header("Authorization", bearer(owner))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("title", "管理员文档", "content", "管理员创建的文档"))))
                .andExpect(status().isOk()).andReturn();
        long ownerDocId = json(ownerDoc).path("data").path("id").asLong();

        // 非管理员不能修改策略
        mvc.perform(put("/api/v1/teams/" + teamId + "/kb-policy").header("Authorization", bearer(member))
                        .contentType(MediaType.APPLICATION_JSON).content("{\"policy\":\"ADMIN_CREATOR\"}"))
                .andExpect(status().isForbidden());

        // 管理员切换为 ADMIN_CREATOR
        MvcResult policyRes = mvc.perform(put("/api/v1/teams/" + teamId + "/kb-policy").header("Authorization", bearer(owner))
                        .contentType(MediaType.APPLICATION_JSON).content("{\"policy\":\"ADMIN_CREATOR\"}"))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(policyRes).path("data").path("kbEditPolicy").asText()).isEqualTo("ADMIN_CREATOR");

        // 成员不能新建文档，但可编辑/恢复自己创建的文档
        mvc.perform(post("/api/v1/teams/" + teamId + "/kb").header("Authorization", bearer(member))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("title", "新文档", "content", "不应成功"))))
                .andExpect(status().isForbidden());
        mvc.perform(post("/api/v1/teams/" + teamId + "/kb").header("Authorization", bearer(member))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("id", memberDocId, "title", "成员文档 V2", "content", "成员更新自己的文档"))))
                .andExpect(status().isOk());
        // 成员不能编辑/恢复他人（管理员）的文档
        mvc.perform(post("/api/v1/teams/" + teamId + "/kb").header("Authorization", bearer(member))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("id", ownerDocId, "title", "篡改", "content", "不应成功"))))
                .andExpect(status().isForbidden());
        MvcResult ownerVersions = mvc.perform(get("/api/v1/teams/" + teamId + "/kb/" + ownerDocId + "/versions")
                        .header("Authorization", bearer(owner)))
                .andExpect(status().isOk()).andReturn();
        long ownerVersionId = json(ownerVersions).path("data").get(0).path("id").asLong();
        mvc.perform(post("/api/v1/teams/" + teamId + "/kb/" + ownerDocId + "/versions/" + ownerVersionId + "/restore")
                        .header("Authorization", bearer(member)))
                .andExpect(status().isForbidden());
        // 管理员可编辑任何文档
        mvc.perform(post("/api/v1/teams/" + teamId + "/kb").header("Authorization", bearer(owner))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("id", memberDocId, "title", "成员文档（管理员修订）", "content", "管理员更新"))))
                .andExpect(status().isOk());
        // 成员仍可查看列表与检索
        mvc.perform(get("/api/v1/teams/" + teamId + "/kb").header("Authorization", bearer(member)))
                .andExpect(status().isOk());

        // 切回 ALL 后成员恢复新建权限；并记录策略变更审计
        mvc.perform(put("/api/v1/teams/" + teamId + "/kb-policy").header("Authorization", bearer(owner))
                        .contentType(MediaType.APPLICATION_JSON).content("{\"policy\":\"ALL\"}"))
                .andExpect(status().isOk());
        mvc.perform(post("/api/v1/teams/" + teamId + "/kb").header("Authorization", bearer(member))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("title", "恢复后的新文档", "content", "成员再次新建成功"))))
                .andExpect(status().isOk());
        MvcResult audit = mvc.perform(get("/api/v1/teams/" + teamId + "/audit?action=KB_POLICY_UPDATE").header("Authorization", bearer(owner)))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(audit).path("data").size()).isEqualTo(2);
    }

    // ---------------- 同步 ----------------

    @Test
    void sync_push_pull_conflict_and_cursor() throws Exception {
        Account a = register(uniq("sync"), "secret123", "同步用户");
        Map<String, Object> push = Map.of(
                "deviceId", "dev-pc-1",
                "items", List.of(
                        Map.of("entityType", "session", "entityId", "s1", "updatedAt", 1000,
                                "payload", Map.of("title", "日报", "model", "deveco/DeepSeek V4.1 Flash")),
                        Map.of("entityType", "message", "entityId", "m1", "updatedAt", 1000,
                                "payload", Map.of("role", "user", "content", "今天做了什么"))
                )
        );
        MvcResult pushRes = mvc.perform(post("/api/v1/sync/push").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON).content(om.writeValueAsString(push)))
                .andExpect(status().isOk()).andReturn();
        JsonNode pushed = json(pushRes).path("data");
        assertThat(pushed.path("accepted").asInt()).isEqualTo(2);
        long cursor = pushed.path("cursor").asLong();
        assertThat(cursor).isGreaterThan(0);

        // 拉取全部
        MvcResult pullRes = mvc.perform(get("/api/v1/sync/pull?since=0&deviceId=dev-pc-2").header("Authorization", bearer(a)))
                .andExpect(status().isOk()).andReturn();
        JsonNode pull = json(pullRes).path("data");
        assertThat(pull.path("changes")).hasSize(2);
        assertThat(pull.path("cursor").asLong()).isEqualTo(cursor);

        // 无新变更
        MvcResult pull2 = mvc.perform(get("/api/v1/sync/pull?since=" + cursor).header("Authorization", bearer(a)))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(pull2).path("data").path("changes")).isEmpty();

        // 旧时间戳冲突
        Map<String, Object> stale = Map.of("deviceId", "dev-pc-2", "items", List.of(
                Map.of("entityType", "session", "entityId", "s1", "updatedAt", 500, "payload", Map.of("title", "旧标题"))));
        MvcResult conflictRes = mvc.perform(post("/api/v1/sync/push").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON).content(om.writeValueAsString(stale)))
                .andExpect(status().isOk()).andReturn();
        JsonNode conflict = json(conflictRes).path("data");
        assertThat(conflict.path("accepted").asInt()).isZero();
        assertThat(conflict.path("conflicts")).hasSize(1);
        assertThat(conflict.path("conflicts").get(0).path("serverUpdatedAt").asLong()).isEqualTo(1000);
        assertThat(conflict.path("conflicts").get(0).path("serverPayload").path("title").asText()).isEqualTo("日报");

        // 新时间戳更新成功
        Map<String, Object> newer = Map.of("deviceId", "dev-pc-2", "items", List.of(
                Map.of("entityType", "session", "entityId", "s1", "updatedAt", 2000, "payload", Map.of("title", "新标题")),
                Map.of("entityType", "message", "entityId", "m1", "updatedAt", 2000, "deleted", true, "payload", Map.of())));
        MvcResult newerRes = mvc.perform(post("/api/v1/sync/push").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON).content(om.writeValueAsString(newer)))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(newerRes).path("data").path("accepted").asInt()).isEqualTo(2);
        long cursor2 = json(newerRes).path("data").path("cursor").asLong();
        assertThat(cursor2).isGreaterThan(cursor);

        MvcResult pull3 = mvc.perform(get("/api/v1/sync/pull?since=" + cursor).header("Authorization", bearer(a)))
                .andExpect(status().isOk()).andReturn();
        JsonNode changes = json(pull3).path("data").path("changes");
        assertThat(changes).hasSize(2);
        assertThat(changes.get(0).path("payload").path("title").asText()).isEqualTo("新标题");
        assertThat(changes.get(1).path("deleted").asBoolean()).isTrue();

        // 其他用户隔离
        Account other = register(uniq("sync2"), "secret123", "另一用户");
        MvcResult otherPull = mvc.perform(get("/api/v1/sync/pull?since=0").header("Authorization", bearer(other)))
                .andExpect(status().isOk()).andReturn();
        assertThat(json(otherPull).path("data").path("changes")).isEmpty();
    }

    // ---------------- 文件 ----------------

    @Test
    void file_presign_upload_download() throws Exception {
        Account a = register(uniq("files"), "secret123", "文件用户");
        MvcResult presign = mvc.perform(post("/api/v1/files/presign").header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("filename", "需求说明.txt", "contentType", "text/plain", "size", 5))))
                .andExpect(status().isOk()).andReturn();
        JsonNode data = json(presign).path("data");
        String fileId = data.path("fileId").asText();
        String uploadUrl = data.path("uploadUrl").asText();
        assertThat(uploadUrl).endsWith(fileId);

        mvc.perform(put(uploadUrl).header("Authorization", bearer(a))
                        .contentType(MediaType.APPLICATION_OCTET_STREAM).content("hello".getBytes()))
                .andExpect(status().isOk());

        MvcResult download = mvc.perform(get("/api/v1/files/" + fileId).header("Authorization", bearer(a)))
                .andExpect(status().isOk()).andReturn();
        assertThat(download.getResponse().getContentAsString(StandardCharsets.UTF_8)).isEqualTo("hello");
        assertThat(download.getResponse().getContentType()).startsWith("text/plain");

        // 其他用户不能上传到该地址
        Account b = register(uniq("files2"), "secret123", "其他用户");
        mvc.perform(put(uploadUrl).header("Authorization", bearer(b))
                        .contentType(MediaType.APPLICATION_OCTET_STREAM).content("hack".getBytes()))
                .andExpect(status().isForbidden());
    }
}
