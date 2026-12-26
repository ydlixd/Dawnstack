package com.dawnstack.team.mapper;

import com.dawnstack.team.dto.TeamDtos.UserInfo;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

/** 只读查询 qs_user（团队模块不依赖认证模块的内部实现）。 */
@Mapper
public interface UserLookupMapper {

    @Select("SELECT id, username, display_name FROM qs_user WHERE id = #{id}")
    UserInfo findById(@Param("id") Long id);

    @Select("SELECT id, username, display_name FROM qs_user WHERE username = #{username}")
    UserInfo findByUsername(@Param("username") String username);
}
