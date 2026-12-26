package com.dawnstack.boot;

import com.dawnstack.auth.entity.User;
import com.dawnstack.auth.service.JwtProperties;
import com.dawnstack.auth.service.JwtService;
import com.dawnstack.common.security.AuthUser;
import org.junit.jupiter.api.Test;

import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.util.Base64;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/** 固定 RSA 密钥配置：两个实例使用同一 PEM 密钥可互相签发/校验令牌；不同密钥应校验失败。 */
class JwtFixedKeyTest {

    private static String toPem(String header, byte[] der) {
        String b64 = Base64.getMimeEncoder(64, "\n".getBytes()).encodeToString(der);
        return "-----BEGIN " + header + "-----\n" + b64 + "\n-----END " + header + "-----";
    }

    @Test
    void fixed_rsa_keys_make_tokens_interoperable_across_instances() throws Exception {
        KeyPairGenerator gen = KeyPairGenerator.getInstance("RSA");
        gen.initialize(2048);
        KeyPair kp1 = gen.generateKeyPair();
        KeyPair kp2 = gen.generateKeyPair();

        JwtProperties p1 = new JwtProperties();
        p1.setPrivateKey(toPem("PRIVATE KEY", kp1.getPrivate().getEncoded()));
        p1.setPublicKey(toPem("PUBLIC KEY", kp1.getPublic().getEncoded()));

        JwtProperties p2 = new JwtProperties();
        p2.setPrivateKey(toPem("PRIVATE KEY", kp2.getPrivate().getEncoded()));
        p2.setPublicKey(toPem("PUBLIC KEY", kp2.getPublic().getEncoded()));

        JwtService serviceA = new JwtService(p1);
        JwtService serviceB = new JwtService(p1); // 另一实例使用同一密钥
        JwtService other = new JwtService(p2);

        User user = new User();
        user.setId(7L);
        user.setUsername("alice");
        user.setDisplayName("爱丽丝");
        String token = serviceA.generateAccessToken(user);

        AuthUser parsed = serviceB.parseAccessToken(token);
        assertThat(parsed.id()).isEqualTo(7L);
        assertThat(parsed.username()).isEqualTo("alice");
        assertThat(parsed.displayName()).isEqualTo("爱丽丝");

        assertThatThrownBy(() -> other.parseAccessToken(token)).isInstanceOf(Exception.class);
    }
}
