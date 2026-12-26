package com.dawnstack.boot;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.dawnstack.realtime.RealtimeEvent;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.messaging.converter.MappingJackson2MessageConverter;
import org.springframework.messaging.simp.stomp.StompCommand;
import org.springframework.messaging.simp.stomp.StompFrameHandler;
import org.springframework.messaging.simp.stomp.StompHeaders;
import org.springframework.messaging.simp.stomp.StompSession;
import org.springframework.messaging.simp.stomp.StompSessionHandlerAdapter;
import org.springframework.test.context.TestPropertySource;
import org.springframework.web.socket.WebSocketHttpHeaders;
import org.springframework.web.socket.client.standard.StandardWebSocketClient;
import org.springframework.web.socket.messaging.WebSocketStompClient;

import java.lang.reflect.Type;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * 实时评论推送集成测试：登录 → 建团队 → 共享会话 → STOMP 订阅 /topic/session.{id} → 发表评论 → 收到 COMMENT_ADDED 广播。
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@TestPropertySource(properties = {
        "spring.datasource.url=jdbc:h2:mem:dawnstack_ws_test;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1;DEFAULT_NULL_ORDERING=HIGH",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "dawnstack.storage.local-dir=./target/test-uploads"
})
class RealtimeWebSocketTest {

    @LocalServerPort
    int port;

    @Autowired
    TestRestTemplate rest;

    @Autowired
    ObjectMapper om;

    private HttpHeaders authHeaders(String token) {
        HttpHeaders h = new HttpHeaders();
        h.setContentType(MediaType.APPLICATION_JSON);
        h.setBearerAuth(token);
        return h;
    }

    private JsonNode exchange(HttpMethod method, String path, String token, Object body) throws Exception {
        HttpEntity<Object> entity = new HttpEntity<>(body, token == null ? new HttpHeaders() : authHeaders(token));
        if (token == null) {
            HttpHeaders h = new HttpHeaders();
            h.setContentType(MediaType.APPLICATION_JSON);
            entity = new HttpEntity<>(body, h);
        }
        ResponseEntity<String> res = rest.exchange(path, method, entity, String.class);
        assertThat(res.getStatusCode().is2xxSuccessful()).as("HTTP " + res.getStatusCode() + " body=" + res.getBody()).isTrue();
        return om.readTree(res.getBody());
    }

    private StompSession connect(String token, long timeoutMs) throws Exception {
        return connect(token, null, timeoutMs);
    }

    private StompSession connect(String token, String origin, long timeoutMs) throws Exception {
        WebSocketStompClient client = new WebSocketStompClient(new StandardWebSocketClient());
        client.setMessageConverter(new MappingJackson2MessageConverter());
        StompHeaders headers = new StompHeaders();
        if (token != null) headers.add("Authorization", "Bearer " + token);
        WebSocketHttpHeaders handshakeHeaders = new WebSocketHttpHeaders();
        if (origin != null) handshakeHeaders.setOrigin(origin);
        return client.connectAsync("ws://localhost:" + port + "/ws", handshakeHeaders, headers,
                new StompSessionHandlerAdapter() {
                }).get(timeoutMs, TimeUnit.MILLISECONDS);
    }

    private long createSharedSession(String token, String sessionId) throws Exception {
        JsonNode team = exchange(HttpMethod.POST, "/api/v1/teams", token, Map.of("name", "实时测试团队-" + sessionId)).path("data");
        long teamId = team.path("id").asLong();
        JsonNode shared = exchange(HttpMethod.POST, "/api/v1/teams/" + teamId + "/sessions", token,
                Map.of("sessionId", sessionId, "title", "实时共享", "agentKey", "deveco",
                        "snapshot", Map.of("messages", List.of()))).path("data");
        return shared.path("id").asLong();
    }

    private String registerUser(String prefix) throws Exception {
        String username = prefix + System.nanoTime() % 1000000;
        JsonNode auth = exchange(HttpMethod.POST, "/api/v1/auth/register", null,
                Map.of("username", username, "password", "secret123", "displayName", "实时用户")).path("data");
        return auth.path("accessToken").asText();
    }

    @Test
    void comment_broadcast_reaches_subscribed_client() throws Exception {
        String suffix = String.valueOf(System.nanoTime() % 1000000);
        String username = "wsuser" + suffix;
        JsonNode auth = exchange(HttpMethod.POST, "/api/v1/auth/register", null,
                Map.of("username", username, "password", "secret123", "displayName", "实时用户")).path("data");
        String token = auth.path("accessToken").asText();

        JsonNode team = exchange(HttpMethod.POST, "/api/v1/teams", token, Map.of("name", "实时测试团队")).path("data");
        long teamId = team.path("id").asLong();
        JsonNode shared = exchange(HttpMethod.POST, "/api/v1/teams/" + teamId + "/sessions", token,
                Map.of("sessionId", "ws-sess-1", "title", "实时共享", "agentKey", "deveco",
                        "snapshot", Map.of("messages", List.of()))).path("data");
        long sharedId = shared.path("id").asLong();

        StompSession session = connect(token, 5000);

        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<RealtimeEvent> received = new AtomicReference<>();
        session.subscribe("/topic/session." + sharedId, new StompFrameHandler() {
            @Override
            public Type getPayloadType(StompHeaders headers) {
                return RealtimeEvent.class;
            }

            @Override
            public void handleFrame(StompHeaders headers, Object payload) {
                received.set((RealtimeEvent) payload);
                latch.countDown();
            }
        });
        Thread.sleep(300);

        exchange(HttpMethod.POST, "/api/v1/sessions/" + sharedId + "/comments", token,
                Map.of("messageId", "m1", "content", "实时推送评论"));

        boolean hit = latch.await(5, TimeUnit.SECONDS);
        assertThat(hit).as("应在 5 秒内收到 COMMENT_ADDED 广播").isTrue();
        RealtimeEvent ev = received.get();
        assertThat(ev.type()).isEqualTo("COMMENT_ADDED");
        assertThat(String.valueOf(ev.payload().get("content"))).isEqualTo("实时推送评论");
        assertThat(String.valueOf(ev.payload().get("sharedSessionId"))).isEqualTo(String.valueOf(sharedId));
        assertThat(String.valueOf(ev.payload().get("authorName"))).isEqualTo("实时用户");

        session.disconnect();
    }

    @Test
    void connect_without_token_is_rejected() {
        assertThatThrownBy(() -> connect(null, 3000)).isInstanceOf(Exception.class);
    }

    @Test
    void websocket_origins_are_explicit_and_unlisted_origin_is_rejected() throws Exception {
        String token = registerUser("wsorigin");
        assertThatThrownBy(() -> connect(token, "https://untrusted.example", 5000))
                .isInstanceOf(Exception.class);

        StompSession allowed = connect(token, "http://localhost:5173", 5000);
        assertThat(allowed.isConnected()).isTrue();
        allowed.disconnect();
    }

    @Test
    void subscribe_to_foreign_session_is_rejected() throws Exception {
        String ownerToken = registerUser("wsowner");
        long sharedId = createSharedSession(ownerToken, "ws-sess-secure-" + System.nanoTime());
        String outsiderToken = registerUser("wsout");

        CountDownLatch errorLatch = new CountDownLatch(1);
        WebSocketStompClient client = new WebSocketStompClient(new StandardWebSocketClient());
        client.setMessageConverter(new MappingJackson2MessageConverter());
        StompHeaders headers = new StompHeaders();
        headers.add("Authorization", "Bearer " + outsiderToken);
        StompSession session = client.connectAsync("ws://localhost:" + port + "/ws", new WebSocketHttpHeaders(), headers,
                new StompSessionHandlerAdapter() {
                    @Override
                    public void handleException(StompSession s, StompCommand command, StompHeaders h, byte[] payload, Throwable exception) {
                        errorLatch.countDown();
                    }

                    @Override
                    public void handleTransportError(StompSession s, Throwable exception) {
                        errorLatch.countDown();
                    }
                }).get(5, TimeUnit.SECONDS);
        session.subscribe("/topic/session." + sharedId, new StompFrameHandler() {
            @Override
            public Type getPayloadType(StompHeaders h) {
                return RealtimeEvent.class;
            }

            @Override
            public void handleFrame(StompHeaders h, Object payload) {
                errorLatch.countDown();
            }
        });
        assertThat(errorLatch.await(5, TimeUnit.SECONDS)).as("非团队成员订阅应被服务端拒绝").isTrue();
        try {
            session.disconnect();
        } catch (Exception ignored) {
        }
    }
}
