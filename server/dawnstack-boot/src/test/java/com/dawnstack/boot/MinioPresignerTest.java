package com.dawnstack.boot;

import com.dawnstack.files.MinioPresigner;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

class MinioPresignerTest {

    @Test
    void presign_put_and_get_urls_contain_sigv4_parameters() {
        MinioPresigner presigner = new MinioPresigner(new MinioPresigner.Config(
                "http://127.0.0.1:9000", "test-access-key", "test-secret-key", "dawnstack", "us-east-1"));
        String put = presigner.presign("PUT", "file/abc-123", 900);
        String get = presigner.presign("GET", "file/abc-123", 900);
        assertThat(put).startsWith("http://127.0.0.1:9000/dawnstack/file/abc-123?");
        assertThat(put).contains("X-Amz-Algorithm=AWS4-HMAC-SHA256")
                .contains("X-Amz-Credential=test-access-key%2F")
                .contains("X-Amz-Expires=900")
                .contains("X-Amz-SignedHeaders=host")
                .containsPattern("X-Amz-Signature=[0-9a-f]{64}");
        assertThat(get).contains("X-Amz-Signature=");
        assertThat(get).isNotEqualTo(put);
    }
}
