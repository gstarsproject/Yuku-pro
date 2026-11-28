import 'dart:convert';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;
import 'package:image_picker/image_picker.dart';

class MavoApi {
  static const String baseUrl = 'https://mavo-api-preview.gstars-business.workers.dev';
  static const FlutterSecureStorage _storage = FlutterSecureStorage();
  static const String _tokenKey = 'mavo_access_token';

  static Future<String?> token() => _storage.read(key: _tokenKey);

  static Future<Map<String, String>> _headers({bool auth = true}) async {
    final headers = <String, String>{'Content-Type': 'application/json'};
    if (auth) {
      final value = await token();
      if (value != null && value.isNotEmpty) headers['Authorization'] = 'Bearer $value';
    }
    return headers;
  }

  static Future<Map<String, dynamic>> _decode(http.Response response) async {
    final body = jsonDecode(response.body) as Map<String, dynamic>;
    if (response.statusCode < 200 || response.statusCode >= 300 || body['success'] != true) {
      throw Exception(body['message'] ?? 'Permintaan gagal (${response.statusCode})');
    }
    return body;
  }

  static Future<Map<String, dynamic>> health() async {
    final response = await http.get(Uri.parse('$baseUrl/health')).timeout(const Duration(seconds: 12));
    return jsonDecode(response.body) as Map<String, dynamic>;
  }

  static Future<void> login(String email, String password) async {
    final response = await http.post(Uri.parse('$baseUrl/api/v1/auth/user/login'),
      headers: await _headers(auth: false),
      body: jsonEncode({'email': email.trim(), 'password': password}));
    final body = await _decode(response);
    await _storage.write(key: _tokenKey, value: body['data']['accessToken'] as String);
  }

  static Future<void> register(String name, String email, String password) async {
    final response = await http.post(Uri.parse('$baseUrl/api/v1/auth/register'),
      headers: await _headers(auth: false),
      body: jsonEncode({'displayName': name.trim(), 'email': email.trim(), 'password': password}));
    final body = await _decode(response);
    await _storage.write(key: _tokenKey, value: body['data']['accessToken'] as String);
  }

  static Future<Map<String, dynamic>> me() async {
    final response = await http.get(Uri.parse('$baseUrl/api/v1/auth/me'), headers: await _headers());
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<List<Map<String, dynamic>>> posts({bool followingOnly = false, String? authorId}) async {
    final query = <String, String>{};
    if (followingOnly) query['following'] = 'true';
    if (authorId != null && authorId.isNotEmpty) query['authorId'] = authorId;
    final uri = Uri.parse('$baseUrl/api/v1/posts').replace(queryParameters: query.isEmpty ? null : query);
    final response = await http.get(uri, headers: await _headers())
      .timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    return (body['data'] as List<dynamic>).map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  static Future<Map<String, dynamic>> createPost({required String content, String audience = 'PUBLIC', List<XFile> files = const [], List<String> taggedUserIds = const []}) async {
    final media = <Map<String, dynamic>>[];
    for (final file in files) {
      media.add(await _uploadMedia(file));
    }
    final response = await http.post(Uri.parse('$baseUrl/api/v1/posts'),
      headers: await _headers(),
      body: jsonEncode({'content': content.trim(), 'audience': audience, 'media': media, 'taggedUserIds': taggedUserIds}))
      .timeout(const Duration(seconds: 25));
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }
  static Future<void> likePost(String postId) async {
    final response = await http.post(Uri.parse('$baseUrl/api/v1/posts/$postId/like'), headers: await _headers(), body: jsonEncode({}));
    await _decode(response);
  }

  static Future<void> unlikePost(String postId) async {
    final response = await http.delete(Uri.parse('$baseUrl/api/v1/posts/$postId/like'), headers: await _headers());
    await _decode(response);
  }

  static Future<List<Map<String, dynamic>>> comments(String postId) async {
    final response = await http.get(Uri.parse('$baseUrl/api/v1/posts/$postId/comments'), headers: await _headers());
    final body = await _decode(response);
    return (body['data'] as List<dynamic>).map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  static Future<void> addComment(String postId, String content) async {
    final response = await http.post(Uri.parse('$baseUrl/api/v1/posts/$postId/comments'),
      headers: await _headers(), body: jsonEncode({'content': content.trim()}));
    await _decode(response);
  }

  static Future<void> followUser(String userId) async {
    final response = await http.post(Uri.parse('$baseUrl/api/v1/users/$userId/follow'), headers: await _headers(), body: jsonEncode({}));
    await _decode(response);
  }

  static Future<void> unfollowUser(String userId) async {
    final response = await http.delete(Uri.parse('$baseUrl/api/v1/users/$userId/follow'), headers: await _headers());
    await _decode(response);
  }

  static Future<Map<String, dynamic>> profile(String userId) async {
    final response = await http.get(Uri.parse('$baseUrl/api/v1/users/$userId/profile'),
      headers: await _headers()).timeout(const Duration(seconds: 15));
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<Map<String, dynamic>> updateProfile({
    required String displayName,
    required String bio,
    String? city,
    String? province,
    Map<String, dynamic>? avatarMedia,
    String? username,
    bool? isPrivate,
  }) async {
    final payload = <String, dynamic>{'displayName': displayName.trim(), 'bio': bio.trim()};
    if (username != null) payload['username'] = username.trim();
    if (isPrivate != null) payload['isPrivate'] = isPrivate;
    if (city != null) payload['city'] = city.trim();
    if (province != null) payload['province'] = province.trim();
    if (avatarMedia != null) payload['avatarMedia'] = avatarMedia;
    final response = await http.patch(Uri.parse('$baseUrl/api/v1/profile'),
      headers: await _headers(),
      body: jsonEncode(payload))
      .timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<Map<String, dynamic>> uploadProfileAvatar(XFile file) async {
    final media = await _uploadMedia(file);
    if (media['mediaType'] != 'IMAGE') throw Exception('Foto profil harus berupa gambar.');
    return media;
  }

  static Future<List<Map<String, dynamic>>> userRelations(String userId, {String type = 'followers'}) async {
    final uri = Uri.parse('$baseUrl/api/v1/users/$userId/relations')
        .replace(queryParameters: {'type': type});
    final response = await http.get(uri, headers: await _headers())
        .timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    return (body['data'] as List<dynamic>)
        .map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  static Future<List<Map<String, dynamic>>> taggedPosts(String userId) async {
    final response = await http.get(Uri.parse('$baseUrl/api/v1/users/$userId/tagged'), headers: await _headers());
    final body = await _decode(response);
    return (body['data'] as List<dynamic>).map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  static Future<List<Map<String, dynamic>>> blockedUsers() async {
    final response = await http.get(Uri.parse('$baseUrl/api/v1/users/blocked'), headers: await _headers());
    final body = await _decode(response);
    return (body['data'] as List<dynamic>).map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  static Future<void> blockUser(String userId) async {
    final response = await http.post(Uri.parse('$baseUrl/api/v1/users/$userId/block'), headers: await _headers(), body: jsonEncode({}));
    await _decode(response);
  }

  static Future<void> unblockUser(String userId) async {
    final response = await http.delete(Uri.parse('$baseUrl/api/v1/users/$userId/block'), headers: await _headers());
    await _decode(response);
  }

  static Future<List<Map<String, dynamic>>> storyArchive() async {
    final response = await http.get(Uri.parse('$baseUrl/api/v1/stories/archive'), headers: await _headers());
    final body = await _decode(response);
    return (body['data'] as List<dynamic>).map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  static Future<Map<String, dynamic>?> creatorVerificationStatus() async {
    final response = await http.get(Uri.parse('$baseUrl/api/v1/creator-verification/me'), headers: await _headers()).timeout(const Duration(seconds: 15));
    final body = await _decode(response);
    if (body['data'] == null) return null;
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<Map<String, dynamic>> submitCreatorVerification({
    required String creatorName,
    required String handle,
    required String category,
    required String reason,
    List<String> documentKeys = const [],
  }) async {
    final response = await http.post(Uri.parse('$baseUrl/api/v1/creator-verification'),
      headers: await _headers(),
      body: jsonEncode({'creatorName': creatorName.trim(), 'handle': handle.trim(), 'category': category.trim(), 'reason': reason.trim(), 'documentKeys': documentKeys}))
      .timeout(const Duration(seconds: 25));
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<String> uploadCreatorVerificationDocument(XFile file) async {
    final bytes = await file.readAsBytes();
    final contentType = file.mimeType?.toLowerCase() ?? _contentType(file.name.toLowerCase());
    if (!['image/jpeg', 'image/png', 'image/webp'].contains(contentType)) {
      throw Exception('Bukti harus berupa JPG, PNG, atau WEBP.');
    }
    if (bytes.isEmpty || bytes.length > 10 * 1024 * 1024) {
      throw Exception('Ukuran setiap bukti maksimal 10 MB.');
    }
    final response = await http.post(
      Uri.parse('$baseUrl/api/v1/creator-verification/document-upload-url'),
      headers: await _headers(),
      body: jsonEncode({'contentType': contentType, 'byteSize': bytes.length}),
    ).timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    final data = Map<String, dynamic>.from(body['data'] as Map);
    final uploaded = await http.put(
      Uri.parse(data['uploadUrl'] as String),
      headers: {'Content-Type': contentType},
      body: bytes,
    ).timeout(const Duration(minutes: 2));
    if (uploaded.statusCode < 200 || uploaded.statusCode >= 300) {
      throw Exception('Bukti gagal diunggah (${uploaded.statusCode}).');
    }
    return data['objectKey'] as String;
  }

  static Future<Map<String, dynamic>> providerVerificationStatus() async {
    final response = await http.get(Uri.parse('$baseUrl/api/v1/provider/verification'), headers: await _headers()).timeout(const Duration(seconds: 15));
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<Map<String, dynamic>> submitProviderVerification(List<String> documentKeys) async {
    final response = await http.post(
      Uri.parse('$baseUrl/api/v1/provider/verification'),
      headers: await _headers(),
      body: jsonEncode({'documentKeys': documentKeys}),
    ).timeout(const Duration(seconds: 25));
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<String> uploadProviderVerificationDocument(XFile file) async {
    final bytes = await file.readAsBytes();
    final contentType = file.mimeType?.toLowerCase() ?? _contentType(file.name.toLowerCase());
    if (!['image/jpeg', 'image/png', 'image/webp'].contains(contentType)) {
      throw Exception('Dokumen harus berupa JPG, PNG, atau WEBP.');
    }
    if (bytes.isEmpty || bytes.length > 10 * 1024 * 1024) {
      throw Exception('Ukuran dokumen maksimal 10 MB.');
    }
    final response = await http.post(
      Uri.parse('$baseUrl/api/v1/provider/verification/document-upload-url'),
      headers: await _headers(),
      body: jsonEncode({'contentType': contentType, 'byteSize': bytes.length}),
    ).timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    final data = Map<String, dynamic>.from(body['data'] as Map);
    final uploaded = await http.put(
      Uri.parse(data['uploadUrl'] as String),
      headers: {'Content-Type': contentType},
      body: bytes,
    ).timeout(const Duration(minutes: 2));
    if (uploaded.statusCode < 200 || uploaded.statusCode >= 300) {
      throw Exception('Dokumen gagal diunggah (${uploaded.statusCode}).');
    }
    return data['objectKey'] as String;
  }

  static Future<List<Map<String, dynamic>>> categories() async {
    final response = await http.get(
      Uri.parse('$baseUrl/api/v1/categories'),
      headers: await _headers(),
    ).timeout(const Duration(seconds: 15));
    final body = await _decode(response);
    return (body['data'] as List<dynamic>)
        .map((e) => Map<String, dynamic>.from(e as Map))
        .toList();
  }

  static Future<List<Map<String, dynamic>>> providerServices() async {
    final response = await http.get(
      Uri.parse('$baseUrl/api/v1/provider/services'),
      headers: await _headers(),
    ).timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    return (body['data'] as List<dynamic>)
        .map((e) => Map<String, dynamic>.from(e as Map))
        .toList();
  }

  static Future<Map<String, dynamic>> createProviderService({
    required String categoryId,
    required String title,
    required String description,
    required String mode,
    required int priceAmount,
    required String priceUnit,
    int? durationMinutes,
    String? city,
    String? province,
  }) async {
    final response = await http.post(
      Uri.parse('$baseUrl/api/v1/provider/services'),
      headers: await _headers(),
      body: jsonEncode({
        'categoryId': categoryId,
        'title': title.trim(),
        'description': description.trim(),
        'mode': mode,
        'priceAmount': priceAmount,
        'priceUnit': priceUnit,
        'durationMinutes': durationMinutes,
        'city': city?.trim(),
        'province': province?.trim(),
      }),
    ).timeout(const Duration(seconds: 25));
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<void> setProviderServicePublished(String serviceId, bool published) async {
    final response = await http.patch(
      Uri.parse('$baseUrl/api/v1/provider/services/$serviceId'),
      headers: await _headers(),
      body: jsonEncode({'isPublished': published}),
    ).timeout(const Duration(seconds: 20));
    await _decode(response);
  }

  static Future<Map<String, dynamic>> providerMe() async {
    final response = await http.get(
      Uri.parse('$baseUrl/api/v1/provider/me'),
      headers: await _headers(),
    ).timeout(const Duration(seconds: 15));
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<Map<String, dynamic>> becomeProvider({
    required String headline,
    required int experienceYears,
    required List<String> languages,
  }) async {
    final response = await http.post(
      Uri.parse('$baseUrl/api/v1/provider/onboard'),
      headers: await _headers(),
      body: jsonEncode({
        'headline': headline.trim(),
        'experienceYears': experienceYears,
        'languages': languages,
      }),
    ).timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<List<Map<String, dynamic>>> bookings() async {
    final response = await http.get(
      Uri.parse('$baseUrl/api/v1/bookings'),
      headers: await _headers(),
    ).timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    return (body['data'] as List<dynamic>)
        .map((e) => Map<String, dynamic>.from(e as Map))
        .toList();
  }

  static Future<Map<String, dynamic>> createBooking({
    required String serviceId,
    required DateTime startsAt,
    required int durationMinutes,
    required String serviceMode,
    int attendeeCount = 1,
    String customerNote = '',
  }) async {
    final response = await http.post(
      Uri.parse('$baseUrl/api/v1/bookings'),
      headers: await _headers(),
      body: jsonEncode({
        'serviceId': serviceId,
        'startsAt': startsAt.toUtc().toIso8601String(),
        'durationMinutes': durationMinutes,
        'serviceMode': serviceMode,
        'attendeeCount': attendeeCount,
        'customerNote': customerNote.trim(),
      }),
    ).timeout(const Duration(seconds: 25));
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<Map<String, dynamic>> createPaymentCheckout(String bookingId) async {
    final response = await http.post(
      Uri.parse('$baseUrl/api/v1/payments/checkout'),
      headers: await _headers(),
      body: jsonEncode({'bookingId': bookingId}),
    ).timeout(const Duration(seconds: 35));
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<Map<String, dynamic>> bookingAction(String bookingId, String action) async {
    final response = await http.post(
      Uri.parse('$baseUrl/api/v1/bookings/$bookingId/action'),
      headers: await _headers(),
      body: jsonEncode({'action': action}),
    ).timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<List<Map<String, dynamic>>> conversations() async {
    final response = await http.get(Uri.parse('$baseUrl/api/v1/conversations'), headers: await _headers()).timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    return (body['data'] as List<dynamic>).map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  static Future<List<Map<String, dynamic>>> searchUsers(String query) async {
    final uri = Uri.parse('$baseUrl/api/v1/users/search').replace(queryParameters: {'q': query.trim()});
    final response = await http.get(uri, headers: await _headers()).timeout(const Duration(seconds: 15));
    final body = await _decode(response);
    return (body['data'] as List<dynamic>).map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  static Future<String> createConversation(String recipientId) async {
    final response = await http.post(Uri.parse('$baseUrl/api/v1/conversations'),
      headers: await _headers(), body: jsonEncode({'recipientId': recipientId})).timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    return body['data']['id'] as String;
  }

  static Future<List<Map<String, dynamic>>> messages(String conversationId) async {
    final response = await http.get(Uri.parse('$baseUrl/api/v1/conversations/$conversationId/messages'),
      headers: await _headers()).timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    return (body['data'] as List<dynamic>).map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  static Future<Map<String, dynamic>> sendMessage(String conversationId, String content) async {
    final response = await http.post(Uri.parse('$baseUrl/api/v1/conversations/$conversationId/messages'),
      headers: await _headers(), body: jsonEncode({'content': content.trim()})).timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<void> markConversationRead(String conversationId) async {
    final response = await http.post(Uri.parse('$baseUrl/api/v1/conversations/$conversationId/read'),
      headers: await _headers(), body: jsonEncode({})).timeout(const Duration(seconds: 15));
    await _decode(response);
  }

  static Future<void> changePassword({required String currentPassword, required String newPassword}) async {
    final response = await http.post(Uri.parse('$baseUrl/api/v1/auth/change-password'),
      headers: await _headers(), body: jsonEncode({'currentPassword': currentPassword, 'newPassword': newPassword}));
    await _decode(response);
  }

  static Future<void> logoutAll() async {
    final response = await http.post(Uri.parse('$baseUrl/api/v1/auth/logout-all'), headers: await _headers(), body: jsonEncode({}));
    await _decode(response);
    await _storage.delete(key: _tokenKey);
  }

  static Future<void> logout() async {
    try {
      await http.post(Uri.parse('$baseUrl/api/v1/auth/logout'), headers: await _headers());
    } finally {
      await _storage.delete(key: _tokenKey);
    }
  }

  static Future<List<Map<String, dynamic>>> stories() async {
    final response = await http.get(Uri.parse('$baseUrl/api/v1/stories'), headers: await _headers())
      .timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    return (body['data'] as List<dynamic>).map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  static Future<String> mediaUrl(String mediaId) async {
    final response = await http.get(Uri.parse('$baseUrl/api/v1/media/$mediaId/url'), headers: await _headers())
      .timeout(const Duration(seconds: 15));
    final body = await _decode(response);
    return body['data']['downloadUrl'] as String;
  }

  static Future<Map<String, dynamic>> _uploadMedia(XFile file) async {
    final path = file.name.toLowerCase();
    final type = file.mimeType?.toLowerCase() ?? '';
    final contentType = type.isNotEmpty ? type : _contentType(path);
    final mediaType = contentType.startsWith('video/') ? 'VIDEO' : 'IMAGE';
    final bytes = await file.readAsBytes();
    final response = await http.post(Uri.parse('$baseUrl/api/v1/media/upload-url'),
      headers: await _headers(),
      body: jsonEncode({'mediaType': mediaType, 'contentType': contentType, 'byteSize': bytes.length}));
    final body = await _decode(response);
    final data = body['data'] as Map<String, dynamic>;
    final uploaded = await http.put(Uri.parse(data['uploadUrl'] as String),
      headers: {'Content-Type': contentType}, body: bytes).timeout(const Duration(minutes: 3));
    if (uploaded.statusCode < 200 || uploaded.statusCode >= 300) {
      throw Exception('File gagal diunggah ke penyimpanan (${uploaded.statusCode}).');
    }
    return {'objectKey': data['objectKey'], 'mediaType': mediaType,
      'contentType': contentType, 'byteSize': bytes.length};
  }

  static String _contentType(String path) {
    if (path.endsWith('.png')) return 'image/png';
    if (path.endsWith('.webp')) return 'image/webp';
    if (path.endsWith('.gif')) return 'image/gif';
    if (path.endsWith('.mp4')) return 'video/mp4';
    if (path.endsWith('.mov')) return 'video/quicktime';
    return 'image/jpeg';
  }

  static Future<Map<String, dynamic>> createStory({
    required XFile file,
    String content = '',
    String audience = 'PUBLIC',
  }) async {
    final media = await _uploadMedia(file);
    final response = await http.post(Uri.parse('$baseUrl/api/v1/stories'),
      headers: await _headers(),
      body: jsonEncode({'content': content.trim(), 'audience': audience, 'media': [media]}))
      .timeout(const Duration(seconds: 30));
    final body = await _decode(response);
    return Map<String, dynamic>.from(body['data'] as Map);
  }

  static Future<List<Map<String, dynamic>>> notifications() async {
    final response = await http.get(Uri.parse('$baseUrl/api/v1/notifications'),
      headers: await _headers()).timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    return (body['data'] as List<dynamic>)
        .map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  static Future<int> unreadNotificationCount() async {
    final response = await http.get(Uri.parse('$baseUrl/api/v1/notifications'),
      headers: await _headers()).timeout(const Duration(seconds: 20));
    final body = await _decode(response);
    return (body['unreadCount'] as num?)?.toInt() ?? 0;
  }

  static Future<void> markNotificationsRead() async {
    final response = await http.post(Uri.parse('$baseUrl/api/v1/notifications'),
      headers: await _headers(), body: jsonEncode({}));
    await _decode(response);
  }
}
