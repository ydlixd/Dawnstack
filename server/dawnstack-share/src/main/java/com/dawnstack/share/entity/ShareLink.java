package com.dawnstack.share.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.time.OffsetDateTime;

@Data
@TableName("qs_share_link")
public class ShareLink {
    @TableId(type = IdType.AUTO)
    private Long id;
    private String token;
    private Long sharedSessionId;
    private String passwordHash;
    private OffsetDateTime expiresAt;
    private Integer revoked;
    private Long createdBy;
    private OffsetDateTime createdAt;
}
