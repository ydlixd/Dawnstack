package com.dawnstack.share.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.dawnstack.share.entity.Comment;
import org.apache.ibatis.annotations.Mapper;

@Mapper
public interface CommentMapper extends BaseMapper<Comment> {
}
