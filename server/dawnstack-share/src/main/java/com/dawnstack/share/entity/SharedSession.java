package com.dawnstack.share.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.time.OffsetDateTime;

@Data
@TableName("qs_shared_session")
public class SharedSession {
    @TableId(type = IdType.AUTO)
    private Long id;
    private Long teamId;
    /** 客户端会话 id */
    private String sessionId;
    private String title;
    private String agentKey;
    /** 脱敏后的消息快照（JSON 字符串） */
    private String snapshot;
    private Long sharedBy;
    private OffsetDateTime createdAt;
    private OffsetDateTime updatedAt;
}
