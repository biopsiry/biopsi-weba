'use server';
import { auth } from '@/auth';
import { getDictionary } from '@/dictionaries';
import prisma from '@/libs/db/prisma';
import { isRateLimited, updateRateLimitCounter } from '@/libs/rate-limiter';
import { logger } from '@/libs/utils/logger';
import { SupportedLanguage } from '@/models/locale';
import { refresh, updateTag } from 'next/cache';

const options = {
  cacheKey: 'update-profile',
};
const log = logger.child('action:profile-update');

export async function profileUpdate(
  lang: SupportedLanguage,
  formData: FormData,
) {
  const dictionary = await getDictionary(lang);
  const session = await auth();

  if (!session?.user) {
    log.error('User not found in session');
    return {
      message: dictionary.api.unauthorized,
      isError: true,
    };
  }

  const isLimited = await isRateLimited(
    session.user.entraUserUuid,
    options.cacheKey,
    10,
  );
  if (isLimited) {
    log.error('User is being rate limited');
    return {
      message: dictionary.api.ratelimit,
      isError: true,
    };
  } else {
    await updateRateLimitCounter(session.user.entraUserUuid, options.cacheKey);
  }

  const localUser = await prisma.user.findFirst({
    where: {
      entraUserUuid: session.user.entraUserUuid,
    },
    include: {
      roles: {
        include: {
          role: true,
        },
        where: {
          OR: [
            {
              expiresAt: {
                gte: new Date(),
              },
            },
            {
              expiresAt: null,
            },
          ],
        },
      },
    },
  });

  const roles = localUser?.roles.map((role) => role.role.strapiRoleUuid) ?? [];

  const isBiopsiMember = roles.includes(
    process.env.NEXT_PUBLIC_BIOPSI_MEMBER_ID!,
  );

  const fields: Record<
    string,
    { value: FormDataEntryValue | null; regex: RegExp; required?: boolean }
  > = {
    username: {
      value: formData.get('username'),

      // Regex checks for:
      // - 3-30 characters
      // - No consecutive underscores or hyphens
      // - Only letters, numbers, underscores, hyphens, and Finnish/Swedish characters
      regex: /^(?!.*[-_]{2})[a-zA-Z0-9äÄöÖåÅ_-]{3,30}$/,
    },
    telegramUsername: {
      value: formData.get('telegramUsername')?.toString().trim().replace(/^@/, '') || null,
      regex: /^[a-zA-Z0-9_]{3,35}$/,
    },
    firstName: {
      value: formData.get('firstName'),
      regex: /^.{2,70}$/,
      required: isBiopsiMember,
    },
    lastName: {
      value: formData.get('lastName'),
      regex: /^.{2,35}$/,
      required: isBiopsiMember,
    },
    domicle: {
      value: formData.get('domicle'),
      regex: /^.{2,35}$/,
      required: isBiopsiMember,
    },
    preferredFullName: {
      value: formData.get('preferredFullName'),
      regex: /^[a-zA-ZäÄöÖåÅ\-\s]{2,100}$/,
    },
    major: {
      value: formData.get('major'),
      regex: /^(BIOTECHNOLOGY|OTHER)$/,
      required: isBiopsiMember,
    },
  };

  const errors = Object.entries(fields)
    .map(([fieldName, { value, regex, required }]) =>
      validateField(
        value?.toString() ?? null,
        regex,
        dictionary,
        fieldName,
        required,
      ),
    )
    .filter((error) => error !== null);

  if (errors.length > 0) {
    return errors[0] as { message: string; isError: boolean; field: string };
  }

  const fieldsToUpdate = Object.fromEntries(
    Object.entries(fields).map(([fieldName, { value }]) => [
      fieldName,
      value ? value.toString() : null,
    ]),
  );

  await prisma.user.update({
    where: {
      entraUserUuid: session.user.entraUserUuid,
    },
    data: {
      lastName: fieldsToUpdate.lastName,
      firstName: fieldsToUpdate.firstName,
      username: fieldsToUpdate.username,
      telegramUsername: fieldsToUpdate.telegramUsername,
      preferredFullName: fieldsToUpdate.preferredFullName,
      major:
        fieldsToUpdate.major === 'BIOTECHNOLOGY'
          ? 'BIOTECHNOLOGY'
            : 'OTHER',
      domicle: fieldsToUpdate.domicle,
    },
  });

  updateTag(`get-cached-user:${session.user.entraUserUuid}`);
  refresh();

  return {
    message: dictionary.api.profile_updated,
    isError: false,
  };
}

function validateField(
  fieldValue: string | null,
  regex: RegExp,
  dictionary: any,
  fieldName: string,
  required?: boolean,
) {
  const fieldNameSnakeCase = fieldName.replace(/([A-Z])/g, '_$1').toLowerCase();

  if (required && !fieldValue) {
    return {
      message: dictionary.api[`invalid_${fieldNameSnakeCase}`],
      isError: true,
      field: fieldName,
    };
  }

  if (fieldValue && !regex.test(fieldValue)) {
    return {
      message: dictionary.api[`invalid_${fieldNameSnakeCase}`],
      isError: true,
      field: fieldName,
    };
  }
  return null;
}
