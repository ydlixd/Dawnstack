package com.dawnstack.boot;

import com.dawnstack.auth.entity.User;
import com.dawnstack.auth.service.JwtProperties;
import com.dawnstack.auth.service.JwtService;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class JwtKeyPersistenceTest {

    private static User user() {
        User user = new User();
        user.setId(9L);
        user.setUsername("local-user");
        user.setDisplayName("本地用户");
        return user;
    }

    @Test
    void generated_local_keys_are_reused_after_a_restart(@TempDir Path directory) throws Exception {
        JwtProperties properties = new JwtProperties();
        properties.setKeyDirectory(directory.toString());

        JwtService first = new JwtService(properties);
        Path privateKey = directory.resolve("jwt-private.pem");
        Path publicKey = directory.resolve("jwt-public.pem");
        assertThat(privateKey).isRegularFile();
        assertThat(publicKey).isRegularFile();
        String originalPrivatePem = Files.readString(privateKey, StandardCharsets.UTF_8);

        JwtService restarted = new JwtService(properties);

        String beforeRestart = first.generateAccessToken(user());
        String afterRestart = restarted.generateAccessToken(user());
        assertThat(restarted.parseAccessToken(beforeRestart).id()).isEqualTo(9L);
        assertThat(first.parseAccessToken(afterRestart).username()).isEqualTo("local-user");
        assertThat(Files.readString(privateKey, StandardCharsets.UTF_8)).isEqualTo(originalPrivatePem);
    }

    @Test
    void an_incomplete_local_key_pair_is_rejected_instead_of_regenerated(@TempDir Path directory)
            throws Exception {
        JwtProperties properties = new JwtProperties();
        properties.setKeyDirectory(directory.toString());
        new JwtService(properties);
        Files.delete(directory.resolve("jwt-public.pem"));

        assertThatThrownBy(() -> new JwtService(properties))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("不完整");
    }
}
