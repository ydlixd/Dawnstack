package com.dawnstack.boot.web;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.dawnstack.common.model.Result;
import com.dawnstack.common.web.ClientIp;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;

/**
 * 认证 / 分享口令接口限流（按客户端 IP，60 秒窗口）：
 * - 认证：限制 POST /api/v1/auth/{login,register,refresh}；
 * - 分享访问：限制 GET /api/v1/shares/{token}，按 IP+token 计数，防止在线爆破访问密码。
 * 超过阈值返回 HTTP 429 + 统一错误体。
 * 后端实现由 dawnstack.rate-limit.store 选择 memory（默认）/ redis。
 *
 * add by ydlixd 2026-12-23: 安全修复 H1/H6。
 * - 旧实现取 X-Forwarded-For 首段作为 IP（可伪造），现改用 ClientIp.resolve（受信代理 + 最右侧）；
 * - 新增分享口令接口限流，旧实现无任何频率限制。
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 10)
public class RateLimitFilter extends OncePerRequestFilter {

    private static final long WINDOW_SECONDS = 60L;

    private final ObjectMapper objectMapper;
    private final RateLimiter rateLimiter;
    private final int authPerMinute;
    private final int sharePerMinute;

    public RateLimitFilter(ObjectMapper objectMapper, RateLimiter rateLimiter,
                           @Value("${dawnstack.rate-limit.auth-per-minute:60}") int authPerMinute,
                           @Value("${dawnstack.rate-limit.share-per-minute:20}") int sharePerMinute) {
        this.objectMapper = objectMapper;
        this.rateLimiter = rateLimiter;
        this.authPerMinute = Math.max(1, authPerMinute);
        this.sharePerMinute = Math.max(1, sharePerMinute);
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String key = limitKey(request);
        if (key == null) {
            chain.doFilter(request, response);
            return;
        }
        boolean shared = key.startsWith("share:");
        int limit = shared ? sharePerMinute : authPerMinute;
        if (!rateLimiter.tryAcquire(key, limit, WINDOW_SECONDS)) {
            response.setStatus(429);
            response.setHeader("Retry-After", "60");
            response.setContentType(MediaType.APPLICATION_JSON_VALUE);
            response.setCharacterEncoding("UTF-8");
            objectMapper.writeValue(response.getWriter(), Result.error(42900, "请求过于频繁，请稍后再试"));
            return;
        }
        chain.doFilter(request, response);
    }

    /** 返回 null 表示该请求不参与限流；否则返回限流 key。 */
    private String limitKey(HttpServletRequest request) {
        String uri = request.getRequestURI();
        String ip = ClientIp.resolve(request);
        if ("POST".equalsIgnoreCase(request.getMethod())) {
            if ("/api/v1/auth/login".equals(uri) || "/api/v1/auth/register".equals(uri) || "/api/v1/auth/refresh".equals(uri)) {
                return "auth:" + ip;
            }
            return null;
        }
        if ("GET".equalsIgnoreCase(request.getMethod()) && uri.startsWith("/api/v1/shares/")) {
            String token = uri.substring("/api/v1/shares/".length());
            if (!token.isBlank() && token.indexOf('/') < 0) {
                String capped = token.length() > 64 ? token.substring(0, 64) : token;
                return "share:" + ip + ":" + capped;
            }
        }
        return null;
    }
}
