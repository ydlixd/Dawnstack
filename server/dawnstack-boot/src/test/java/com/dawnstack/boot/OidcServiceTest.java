package com.dawnstack.boot;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.dawnstack.auth.dto.AuthDtos.TokenResponse;
import com.dawnstack.auth.dto.AuthDtos.UserView;
import com.dawnstack.auth.service.AuthService;
import com.dawnstack.auth.service.OidcProperties;
import com.dawnstack.auth.service.OidcService;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class OidcServiceTest {

    @Test
    void oidc_authorize_and_callback_exchange_code_and_map_user() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        int port = server.getAddress().getPort();
        String base = "http://127.0.0.1:" + port;
        server.createContext("/token", ex -> {
            String body = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            boolean ok = body.contains("grant_type=authorization_code") && body.contains("code=abc123") && body.contains("client_id=qs-client");
            byte[] out = (ok ? "{\"access_token\":\"at-1\",\"id_token\":\"x.y.z\"}" : "{\"error\":\"bad\"}").getBytes(StandardCharsets.UTF_8);
            ex.sendResponseHeaders(ok ? 200 : 400, out.length);
            ex.getResponseBody().write(out);
            ex.close();
        });
        server.createContext("/userinfo", ex -> {
            boolean ok = "Bearer at-1".equals(ex.getRequestHeaders().getFirst("Authorization"));
            byte[] out = (ok ? "{\"sub\":\"u-1\",\"preferred_username\":\"zhangsan\",\"name\":\"张三\",\"email\":\"z@example.com\"}" : "{}").getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().add("Content-Type", "application/json");
            ex.sendResponseHeaders(ok ? 200 : 401, out.length);
            ex.getResponseBody().write(out);
            ex.close();
        });
        server.start();
        try {
            OidcProperties props = new OidcProperties();
            props.setEnabled(true);
            props.setIssuer(base);
            props.setAuthorizationEndpoint(base + "/authorize");
            props.setTokenEndpoint(base + "/token");
            props.setUserinfoEndpoint(base + "/userinfo");
            props.setClientId("qs-client");
            props.setClientSecret("qs-secret");
            props.setRedirectUri("app://dawnstack/oidc-callback");
            AuthService auth = mock(AuthService.class);
            TokenResponse expected = new TokenResponse("access", "refresh", 900, new UserView(1L, "oidc_zhangsan", "张三", "z@example.com"));
            when(auth.oidcLogin(anyString(), anyString(), any())).thenReturn(expected);
            OidcService svc = new OidcService(props, auth, new ObjectMapper());
            Map<String, Object> status = svc.status();
            assertThat(status.get("enabled")).isEqualTo(true);
            OidcService.OidcAuthorizeResult authz = svc.authorize(null);
            assertThat(authz.authorizeUrl()).contains("response_type=code").contains("client_id=qs-client").contains("state=");
            assertThat(authz.state()).isNotBlank();
            TokenResponse token = svc.callback("abc123", authz.state(), null);
            assertThat(token.accessToken()).isEqualTo("access");
            assertThat(token.user().username()).isEqualTo("oidc_zhangsan");
        } finally {
            server.stop(0);
        }
    }
}
