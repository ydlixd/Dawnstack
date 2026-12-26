package com.dawnstack.auth.service;

import org.springframework.boot.context.properties.ConfigurationProperties;

import java.time.Duration;

@ConfigurationProperties(prefix = "dawnstack.jwt")
public class JwtProperties {
    private Duration accessTokenTtl = Duration.ofMinutes(15);
    private Duration refreshTokenTtl = Duration.ofDays(7);
    /** 固定 RSA 私钥/公钥 PEM 文件路径（生产多实例部署必须配置；未配置时启动生成临时密钥对） */
    private String privateKeyPath = "";
    private String publicKeyPath = "";
    /** 也可直接内联 PEM 内容（便于通过密钥管理注入） */
    private String privateKey = "";
    private String publicKey = "";
    /** 未配置显式密钥时，持久化的自动生成 RSA 密钥目录（默认单实例/开发使用） */
    private String keyDirectory = "./data/jwt";
    /** 刷新令牌存储：memory（默认）或 redis */
    private String refreshStore = "memory";

    public Duration getAccessTokenTtl() {
        return accessTokenTtl;
    }

    public void setAccessTokenTtl(Duration accessTokenTtl) {
        this.accessTokenTtl = accessTokenTtl;
    }

    public Duration getRefreshTokenTtl() {
        return refreshTokenTtl;
    }

    public void setRefreshTokenTtl(Duration refreshTokenTtl) {
        this.refreshTokenTtl = refreshTokenTtl;
    }

    public String getPrivateKeyPath() { return privateKeyPath; }
    public void setPrivateKeyPath(String privateKeyPath) { this.privateKeyPath = privateKeyPath; }
    public String getPublicKeyPath() { return publicKeyPath; }
    public void setPublicKeyPath(String publicKeyPath) { this.publicKeyPath = publicKeyPath; }
    public String getPrivateKey() { return privateKey; }
    public void setPrivateKey(String privateKey) { this.privateKey = privateKey; }
    public String getPublicKey() { return publicKey; }
    public void setPublicKey(String publicKey) { this.publicKey = publicKey; }
    public String getKeyDirectory() { return keyDirectory; }
    public void setKeyDirectory(String keyDirectory) { this.keyDirectory = keyDirectory; }
    public String getRefreshStore() { return refreshStore; }
    public void setRefreshStore(String refreshStore) { this.refreshStore = refreshStore; }
}
