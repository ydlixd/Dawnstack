package com.dawnstack.auth.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.dawnstack.auth.dto.AuthDtos.TokenResponse;
import com.dawnstack.common.exception.ApiException;
import io.jsonwebtoken.Claims;
import io.jsonwebtoken.JwsHeader;
import io.jsonwebtoken.JwtParserBuilder;
import io.jsonwebtoken.Jwts;
import org.springframework.stereotype.Service;

import java.math.BigInteger;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.spec.RSAPublicKeySpec;
import java.time.Duration;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 企业 OIDC / SSO：授权码模式（Authorization Code Flow，带 PKCE 与 nonce）。
 * 支持直接配置 authorization/token/userinfo 端点，或在仅配置 issuer 时通过 /.well-known/openid-configuration 自动发现。
 *
 * add by ydlixd 2026-12-23: 安全修复 H2/H3。
 * - callback 强制要求 state 存在且一次性消费（旧实现 state 缺省时直接跳过 CSRF 校验）；
 * - redirect_uri 只允许使用服务端配置值，或 https / 本机 http / 自定义 app scheme，禁止任意回调地址；
 * - 授权请求加入 PKCE(S256) 与 nonce；
 * - id_token 仅在通过 JWKS 验签并校验 iss/aud/exp/nonce 后作为 userinfo 的兜底，旧实现直接 base64 解码明文 payload 即信任；
 * - 本地账号映射用户名以不可变的 sub 为基准，并在注册侧禁止 oidc_ 前缀，防止预注册同名账号劫持 SSO 登录。
 */
@Service
public class OidcService {

    public record OidcAuthorizeResult(String authorizeUrl, String state, String redirectUri) {
    }

    private record StateEntry(String redirectUri, long expiresAt, String nonce, String codeVerifier) {
    }

    private record Endpoints(String authorizationEndpoint, String tokenEndpoint, String userinfoEndpoint, String jwksUri) {
    }

    private static final long DISCOVERY_TTL_MS = 10 * 60 * 1000;
    private static final long STATE_TTL_MS = 10 * 60 * 1000;

    private final OidcProperties props;
    private final AuthService authService;
    private final ObjectMapper objectMapper;
    private final HttpClient httpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    private final SecureRandom random = new SecureRandom();
    private final Map<String, StateEntry> states = new ConcurrentHashMap<>();
    private volatile Endpoints discovered;
    private volatile long discoveredAt;
    private volatile Map<String, PublicKey> jwksCache = Map.of();
    private volatile long jwksFetchedAt;

    public OidcService(OidcProperties props, AuthService authService, ObjectMapper objectMapper) {
        this.props = props;
        this.authService = authService;
        this.objectMapper = objectMapper;
    }

    public Map<String, Object> status() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("enabled", props.isEnabled());
        out.put("issuer", props.getIssuer());
        out.put("clientId", props.getClientId());
        out.put("scopes", props.getScopes());
        out.put("authorizationEndpoint", props.getAuthorizationEndpoint());
        out.put("callbackPath", "/api/v1/auth/oidc/callback");
        return out;
    }

    public OidcAuthorizeResult authorize(String redirectUriOverride) {
        ensureEnabled();
        Endpoints ep = resolveEndpoints();
        String redirectUri = resolveRedirectUri(redirectUriOverride);
        if (props.getClientId() == null || props.getClientId().isBlank()) throw ApiException.badRequest("缺少 OIDC client-id 配置");
        byte[] stateBytes = new byte[24];
        random.nextBytes(stateBytes);
        String state = Base64.getUrlEncoder().withoutPadding().encodeToString(stateBytes);
        byte[] nonceBytes = new byte[24];
        random.nextBytes(nonceBytes);
        String nonce = Base64.getUrlEncoder().withoutPadding().encodeToString(nonceBytes);
        byte[] verifierBytes = new byte[32];
        random.nextBytes(verifierBytes);
        String codeVerifier = Base64.getUrlEncoder().withoutPadding().encodeToString(verifierBytes);
        String codeChallenge = Base64.getUrlEncoder().withoutPadding()
                .encodeToString(sha256(codeVerifier.getBytes(StandardCharsets.US_ASCII)));
        states.entrySet().removeIf((e) -> e.getValue().expiresAt() < System.currentTimeMillis());
        if (states.size() > 10_000) states.clear();
        states.put(state, new StateEntry(redirectUri, System.currentTimeMillis() + STATE_TTL_MS, nonce, codeVerifier));
        String scope = props.getScopes() == null || props.getScopes().isBlank() ? "openid profile email" : props.getScopes();
        StringBuilder url = new StringBuilder(ep.authorizationEndpoint());
        url.append(ep.authorizationEndpoint().contains("?") ? "&" : "?");
        url.append("response_type=code");
        url.append("&client_id=").append(enc(props.getClientId()));
        url.append("&redirect_uri=").append(enc(redirectUri));
        url.append("&scope=").append(enc(scope));
        url.append("&state=").append(enc(state));
        url.append("&nonce=").append(enc(nonce));
        url.append("&code_challenge=").append(enc(codeChallenge));
        url.append("&code_challenge_method=S256");
        return new OidcAuthorizeResult(url.toString(), state, redirectUri);
    }

    public TokenResponse callback(String code, String state, String redirectUriOverride) {
        ensureEnabled();
        if (code == null || code.isBlank()) throw ApiException.badRequest("缺少 OIDC 授权码 code");
        if (state == null || state.isBlank()) throw ApiException.unauthorized("缺少 OIDC state");
        StateEntry entry = states.remove(state);
        if (entry == null || entry.expiresAt() < System.currentTimeMillis()) {
            throw ApiException.unauthorized("OIDC state 无效或已过期");
        }
        String redirectUri = entry.redirectUri();
        if (redirectUriOverride != null && !redirectUriOverride.isBlank() && !redirectUriOverride.equals(redirectUri)) {
            throw ApiException.unauthorized("OIDC redirect_uri 与授权请求不一致");
        }
        if (redirectUri.isBlank()) throw ApiException.badRequest("缺少 OIDC redirectUri");
        Endpoints ep = resolveEndpoints();
        if (ep.tokenEndpoint() == null || ep.tokenEndpoint().isBlank()) throw ApiException.badRequest("未配置 OIDC token 端点");

        String form = "grant_type=authorization_code"
                + "&code=" + enc(code)
                + "&redirect_uri=" + enc(redirectUri)
                + "&client_id=" + enc(props.getClientId())
                + "&code_verifier=" + enc(entry.codeVerifier())
                + (props.getClientSecret() != null && !props.getClientSecret().isBlank() ? "&client_secret=" + enc(props.getClientSecret()) : "");
        JsonNode tokenJson = postForm(ep.tokenEndpoint(), form, null);
        String accessToken = tokenJson.path("access_token").asText("");
        String idToken = tokenJson.path("id_token").asText("");

        JsonNode claims = null;
        if (ep.userinfoEndpoint() != null && !ep.userinfoEndpoint().isBlank() && !accessToken.isBlank()) {
            claims = getUserInfo(ep.userinfoEndpoint(), accessToken);
        }
        if ((claims == null || claims.isMissingNode() || claims.isEmpty()) && !idToken.isBlank()) {
            // 仅在验签并校验 iss/aud/exp/nonce 通过后才采信 id_token 声明
            claims = verifyIdToken(idToken, entry.nonce());
        }
        if (claims == null || claims.isMissingNode()) {
            throw ApiException.unauthorized("OIDC 未返回可验证的用户信息");
        }
        String sub = claims.path("sub").asText("");
        String preferred = claims.path("preferred_username").asText("");
        String email = claims.path("email").asText("");
        String name = claims.path("name").asText("");
        // 提供方显式声明邮箱未验证时不采信
        if (claims.has("email_verified") && !claims.path("email_verified").asBoolean(false)) email = "";
        String rawUsername = firstNonBlank(sub, preferred, email);
        if (rawUsername.isBlank()) throw ApiException.unauthorized("OIDC 用户信息缺少用户名/sub");
        String username = buildOidcUsername(sub, rawUsername);
        String displayName = firstNonBlank(name, preferred, rawUsername);
        return authService.oidcLogin(username, displayName, email.isBlank() ? null : email);
    }

    private String resolveRedirectUri(String redirectUriOverride) {
        String configured = props.getRedirectUri();
        if (configured != null && !configured.isBlank()) {
            if (!isAllowedRedirectUri(configured)) throw ApiException.badRequest("配置的 OIDC redirect-uri 不合法");
            return configured.trim();
        }
        if (redirectUriOverride == null || redirectUriOverride.isBlank()) {
            throw ApiException.badRequest("缺少 OIDC redirectUri（可在请求中传入或配置 dawnstack.oidc.redirect-uri）");
        }
        if (!isAllowedRedirectUri(redirectUriOverride)) {
            throw ApiException.badRequest("OIDC redirectUri 不被允许（仅支持 https、本机 http 或 app scheme）");
        }
        return redirectUriOverride.trim();
    }

    private static boolean isAllowedRedirectUri(String value) {
        if (value == null || value.isBlank()) return false;
        try {
            URI uri = URI.create(value.trim());
            if (uri.getRawUserInfo() != null) return false;
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(java.util.Locale.ROOT);
            if ("https".equals(scheme) || "app".equals(scheme)) return true;
            if ("http".equals(scheme)) {
                String host = uri.getHost();
                return host != null && (host.equalsIgnoreCase("localhost") || host.equals("127.0.0.1") || host.equals("::1") || host.equals("[::1]"));
            }
            return false;
        } catch (Exception e) {
            return false;
        }
    }

    private static String buildOidcUsername(String sub, String fallback) {
        String base = sub == null || sub.isBlank() ? fallback : sub;
        String sanitized = base.replaceAll("[^A-Za-z0-9._@-]", "_");
        String username = "oidc_" + sanitized;
        if (username.length() > 60) {
            // 截断时追加主体哈希，避免不同 sub 截断后碰撞到同一账号
            String hash = toHex(sha256(base.getBytes(StandardCharsets.UTF_8))).substring(0, 12);
            username = username.substring(0, 60 - 1 - hash.length()) + "_" + hash;
        }
        return username;
    }

    private void ensureEnabled() {
        if (!props.isEnabled()) throw ApiException.badRequest("未启用 OIDC 登录（设置 dawnstack.oidc.enabled=true）");
    }

    private Endpoints resolveEndpoints() {
        String auth = props.getAuthorizationEndpoint() == null ? "" : props.getAuthorizationEndpoint();
        String token = props.getTokenEndpoint() == null ? "" : props.getTokenEndpoint();
        String userinfo = props.getUserinfoEndpoint() == null ? "" : props.getUserinfoEndpoint();
        if (!auth.isBlank() && !token.isBlank()) return new Endpoints(auth, token, userinfo, "");
        String issuer = props.getIssuer() == null ? "" : props.getIssuer();
        if (issuer.isBlank()) throw ApiException.badRequest("未配置 OIDC issuer 或 authorization/token 端点");
        Endpoints d = discover();
        return new Endpoints(firstNonBlank(auth, d.authorizationEndpoint()), firstNonBlank(token, d.tokenEndpoint()),
                firstNonBlank(userinfo, d.userinfoEndpoint()), d.jwksUri());
    }

    private Endpoints discover() {
        long now = System.currentTimeMillis();
        Endpoints current = discovered;
        if (current != null && now - discoveredAt <= DISCOVERY_TTL_MS) return current;
        String issuer = props.getIssuer();
        if (issuer == null || issuer.isBlank()) throw ApiException.badRequest("未配置 OIDC issuer 或 authorization/token 端点");
        try {
            String discoveryUrl = issuer.replaceAll("/+$", "") + "/.well-known/openid-configuration";
            HttpRequest req = HttpRequest.newBuilder(URI.create(discoveryUrl)).timeout(Duration.ofSeconds(10)).GET().build();
            HttpResponse<String> res = httpClient.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() / 100 != 2) throw ApiException.badRequest("OIDC 发现文档请求失败（HTTP " + res.statusCode() + "）");
            JsonNode j = objectMapper.readTree(res.body());
            Endpoints e = new Endpoints(j.path("authorization_endpoint").asText(""), j.path("token_endpoint").asText(""),
                    j.path("userinfo_endpoint").asText(""), j.path("jwks_uri").asText(""));
            discovered = e;
            discoveredAt = now;
            return e;
        } catch (ApiException e) {
            throw e;
        } catch (Exception e) {
            throw ApiException.badRequest("OIDC 发现文档获取失败");
        }
    }

    private JsonNode postForm(String url, String form, String bearer) {
        try {
            HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(url))
                    .timeout(Duration.ofSeconds(15))
                    .header("Content-Type", "application/x-www-form-urlencoded")
                    .header("Accept", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(form));
            if (bearer != null && !bearer.isBlank()) b.header("Authorization", "Bearer " + bearer);
            HttpResponse<String> res = httpClient.send(b.build(), HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() / 100 != 2) throw ApiException.unauthorized("OIDC token 交换失败（HTTP " + res.statusCode() + "）");
            return objectMapper.readTree(res.body());
        } catch (ApiException e) {
            throw e;
        } catch (Exception e) {
            throw ApiException.unauthorized("OIDC token 交换异常");
        }
    }

    private JsonNode getUserInfo(String url, String accessToken) {
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                    .timeout(Duration.ofSeconds(10))
                    .header("Authorization", "Bearer " + accessToken)
                    .header("Accept", "application/json")
                    .GET()
                    .build();
            HttpResponse<String> res = httpClient.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() / 100 != 2) return null;
            return objectMapper.readTree(res.body());
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * 验签并校验 id_token（iss / aud / exp / nonce），通过返回 claims，否则返回 null。
     * 签名公钥来自提供方 JWKS（dawnstack.oidc.jwks-uri 或 issuer 发现文档）。
     */
    private JsonNode verifyIdToken(String idToken, String expectedNonce) {
        try {
            Map<String, PublicKey> keys = fetchJwks();
            if (keys.isEmpty()) return null;
            String kid = peekKeyId(idToken);
            if (kid != null) {
                PublicKey key = keys.get(kid);
                if (key == null) return null;
                Claims claims = parseAndValidate(idToken, key);
                return checkNonce(claims, expectedNonce);
            }
            for (PublicKey key : keys.values()) {
                try {
                    Claims claims = parseAndValidate(idToken, key);
                    return checkNonce(claims, expectedNonce);
                } catch (Exception ignored) {
                    // 尝试下一个公钥
                }
            }
            return null;
        } catch (Exception e) {
            return null;
        }
    }

    private Claims parseAndValidate(String idToken, PublicKey key) {
        JwtParserBuilder pb = Jwts.parser().keyLocator(h -> key);
        String issuer = props.getIssuer();
        if (issuer != null && !issuer.isBlank()) pb.requireIssuer(issuer.replaceAll("/+$", ""));
        String clientId = props.getClientId();
        if (clientId != null && !clientId.isBlank()) pb.requireAudience(clientId);
        return pb.build().parseSignedClaims(idToken).getPayload();
    }

    private JsonNode checkNonce(Claims claims, String expectedNonce) {
        Object tokenNonce = claims.get("nonce");
        if (tokenNonce != null && expectedNonce != null && !expectedNonce.isBlank() && !expectedNonce.equals(String.valueOf(tokenNonce))) {
            return null;
        }
        return objectMapper.valueToTree(claims);
    }

    private static String peekKeyId(String jwt) {
        try {
            String[] parts = jwt.split("\\.");
            if (parts.length < 2) return null;
            JsonNode header = new ObjectMapper().readTree(new String(Base64.getUrlDecoder().decode(parts[0]), StandardCharsets.UTF_8));
            String kid = header.path("kid").asText("");
            return kid.isBlank() ? null : kid;
        } catch (Exception e) {
            return null;
        }
    }

    private Map<String, PublicKey> fetchJwks() {
        long now = System.currentTimeMillis();
        Map<String, PublicKey> cached = jwksCache;
        if (!cached.isEmpty() && now - jwksFetchedAt <= DISCOVERY_TTL_MS) return cached;
        String jwksUri = resolveJwksUri();
        if (jwksUri.isBlank()) return cached;
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(jwksUri))
                    .timeout(Duration.ofSeconds(10)).header("Accept", "application/json").GET().build();
            HttpResponse<String> res = httpClient.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() / 100 != 2) return cached;
            JsonNode doc = objectMapper.readTree(res.body());
            Map<String, PublicKey> map = new HashMap<>();
            JsonNode keys = doc.path("keys");
            if (keys.isArray()) {
                int idx = 0;
                for (JsonNode k : keys) {
                    idx++;
                    if (!"RSA".equals(k.path("kty").asText())) continue;
                    String n = k.path("n").asText("");
                    String e = k.path("e").asText("");
                    if (n.isBlank() || e.isBlank()) continue;
                    BigInteger modulus = new BigInteger(1, Base64.getUrlDecoder().decode(n));
                    BigInteger exponent = new BigInteger(1, Base64.getUrlDecoder().decode(e));
                    PublicKey pub = KeyFactory.getInstance("RSA").generatePublic(new RSAPublicKeySpec(modulus, exponent));
                    String kid = k.path("kid").asText("");
                    map.put(kid.isBlank() ? ("__idx_" + idx) : kid, pub);
                }
            }
            jwksCache = map;
            jwksFetchedAt = now;
            return map;
        } catch (Exception e) {
            return cached;
        }
    }

    private String resolveJwksUri() {
        if (props.getJwksUri() != null && !props.getJwksUri().isBlank()) return props.getJwksUri().replaceAll("/+$", "");
        String issuer = props.getIssuer();
        if (issuer == null || issuer.isBlank()) return "";
        try {
            Endpoints d = discover();
            if (d.jwksUri() != null && !d.jwksUri().isBlank()) return d.jwksUri();
        } catch (Exception ignored) {
        }
        return issuer.replaceAll("/+$", "") + "/.well-known/jwks.json";
    }

    private static byte[] sha256(byte[] input) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(input);
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 not available", e);
        }
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(String.format("%02x", b));
        return sb.toString();
    }

    private static String enc(String s) {
        return URLEncoder.encode(s == null ? "" : s, StandardCharsets.UTF_8);
    }

    private static String firstNonBlank(String... values) {
        for (String v : values) if (v != null && !v.isBlank()) return v;
        return "";
    }
}
