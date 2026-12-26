package com.dawnstack.auth.service;

import lombok.Data;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.stereotype.Component;

@Data
@Component
@ConfigurationProperties(prefix = "dawnstack.oidc")
public class OidcProperties {
    private boolean enabled = false;
    private String issuer = "";
    private String authorizationEndpoint = "";
    private String tokenEndpoint = "";
    private String userinfoEndpoint = "";
    /** 可选：直接指定 JWKS 端点（未配置时由 issuer 的 /.well-known/openid-configuration 自动发现） */
    private String jwksUri = "";
    private String clientId = "";
    private String clientSecret = "";
    private String scopes = "openid profile email";
    private String redirectUri = "";
}
