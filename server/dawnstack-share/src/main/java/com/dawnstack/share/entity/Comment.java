package com.dawnstack.share.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.time.OffsetDateTime;

@Data
@TableName("qs_comment")
public class Comment {
    @TableId(type = IdType.AUTO)
    private Long id;
    private Long sharedSessionId;
    private String messageId;
    private Long authorId;
    private String content;
    private OffsetDateTime createdAt;
}
