package com.dawnstack.common.web;

import jakarta.servlet.http.HttpServletRequest;

import java.net.InetAddress;

/**
 * 解析客户端真实 IP（限流 key / 审计日志共用）。
 *
 * add by ydlixd 2026-12-23: 安全修复 H1/M6。
 * 旧实现直接取 X-Forwarded-For 的第一段，而 nginx 使用 `$proxy_add_x_forwarded_for`
 * 会把客户端自带的值放在最左侧，真实来源追加在最右侧，攻击者因此可任意伪造来源 IP 绕过限流、污染审计日志。
 * 现规则：
 * - 仅当直连方（remoteAddr）是本机/内网地址（即反向代理）时才采信 X-Forwarded-For；
 * - 采信时取最右侧非空项（由最近的受信代理追加）；
 * - 直连公网客户端发来的 X-Forwarded-For 一律忽略。
 */
public final class ClientIp {

    private ClientIp() {
    }

    public static String resolve(HttpServletRequest request) {
        if (request == null) return null;
        String remote = request.getRemoteAddr();
        if (!isTrustedProxy(remote)) return remote;
        String xff = request.getHeader("X-Forwarded-For");
        if (xff == null || xff.isBlank()) return remote;
        String[] parts = xff.split(",");
        for (int i = parts.length - 1; i >= 0; i--) {
            String candidate = parts[i].trim();
            if (!candidate.isEmpty() && candidate.length() <= 64 && candidate.indexOf(' ') < 0) {
                return candidate;
            }
        }
        return remote;
    }

    private static boolean isTrustedProxy(String ip) {
        if (ip == null || ip.isBlank()) return false;
        // 仅解析 IP 字面量，避免把任意主机名交给 DNS 解析
        if (!ip.matches("^[0-9a-fA-F:.]+$")) return false;
        try {
            InetAddress addr = InetAddress.getByName(ip);
            return addr.isLoopbackAddress() || addr.isSiteLocalAddress() || addr.isLinkLocalAddress();
        } catch (Exception e) {
            return false;
        }
    }
}
