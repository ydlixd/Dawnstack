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
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/** 版本保留策略：dawnstack.kb.version-retain=3 时，多次保存后仅保留最近 3 个版本快照。 */
@SpringBootTest
@AutoConfigureMockMvc
@TestPropertySource(properties = {
        "spring.datasource.url=jdbc:h2:mem:dawnstack_kb_retain;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1;DEFAULT_NULL_ORDERING=HIGH",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "dawnstack.storage.local-dir=./target/test-uploads",
        "dawnstack.kb.version-retain=3"
})
class KbVersionRetentionTest {

    @Autowired
    MockMvc mvc;

    @Autowired
    ObjectMapper om;

    private JsonNode json(MvcResult r) throws Exception {
        return om.readTree(r.getResponse().getContentAsString(StandardCharsets.UTF_8));
    }

    @Test
    void retains_only_latest_versions() throws Exception {
        String username = "retain" + (System.nanoTime() % 1000000);
        MvcResult reg = mvc.perform(post("/api/v1/auth/register").contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("username", username, "password", "secret123", "displayName", "保留测试"))))
                .andExpect(status().isOk()).andReturn();
        String token = "Bearer " + json(reg).path("data").path("accessToken").asText();
        MvcResult team = mvc.perform(post("/api/v1/teams").header("Authorization", token)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"name\":\"保留团队\"}"))
                .andExpect(status().isOk()).andReturn();
        long teamId = json(team).path("data").path("id").asLong();
        MvcResult docRes = mvc.perform(post("/api/v1/teams/" + teamId + "/kb").header("Authorization", token)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(om.writeValueAsString(Map.of("title", "v1", "content", "第一次内容"))))
                .andExpect(status().isOk()).andReturn();
        long docId = json(docRes).path("data").path("id").asLong();
        // 再更新 4 次，共产生 5 个版本快照，但仅保留最近 3 个
        for (int i = 2; i <= 5; i++) {
            Map<String, Object> body = new HashMap<>();
            body.put("id", docId);
            body.put("title", "v" + i);
            body.put("content", "第 " + i + " 次内容");
            mvc.perform(post("/api/v1/teams/" + teamId + "/kb").header("Authorization", token)
                            .contentType(MediaType.APPLICATION_JSON).content(om.writeValueAsString(body)))
                    .andExpect(status().isOk());
        }
        MvcResult versions = mvc.perform(get("/api/v1/teams/" + teamId + "/kb/" + docId + "/versions").header("Authorization", token))
                .andExpect(status().isOk()).andReturn();
        JsonNode rows = json(versions).path("data");
        assertThat(rows.size()).isEqualTo(3);
        assertThat(rows.get(0).path("title").asText()).isEqualTo("v5");
        assertThat(rows.get(1).path("title").asText()).isEqualTo("v4");
        assertThat(rows.get(2).path("title").asText()).isEqualTo("v3");
        // 列表仅返回最近 20 条（此处为 3 条）且内容与版本一致
        assertThat(rows.get(0).path("contentPreview").asText()).contains("第 5 次内容");
    }
}
