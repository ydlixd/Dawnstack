package com.dawnstack.common.security;

import java.security.Principal;

/** 认证主体：放入 SecurityContext / WebSocket 会话，供各业务模块获取当前登录用户。 */
public record AuthUser(Long id, String username, String displayName) implements Principal {

    @Override
    public String getName() {
        return username;
    }
}
